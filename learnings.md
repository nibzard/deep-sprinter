# Learnings

## 2026-11-27

- The baseline already has a TypeScript service interface, a Bun HTTP adapter and a versioned OpenAPI document. Reuse that boundary for the API-first design. [Server entry point](https://github.com/nibzard/durable-researcher/blob/master/src/api/server.ts) · [API routes](https://github.com/nibzard/durable-researcher/blob/master/src/api/routes.ts)
- Keep finding data in the public contract and json-render mapping in the web client. The API and worker can run without the web client.
- Open questions for implementation include stream behavior through the deployment proxy and schema parity between the client and API. See the [research notes](/notes/deep-sprinter-api-architecture.md).

### Development setup

Verified on 2026-11-27 (T001), on 2026-11-28 (T090) and on 2026-11-29 (T093 and T094). The [development setup research notes](/notes/deep-sprinter-dev-setup.md) have the commands, the probes and the open questions.

Setup and quickstart, 2026-11-27 (T001):

- The system PostgreSQL 16 cluster owns `127.0.0.1:5432`. No task of Deep Sprinter started it, so it stays running. Do not stop it.
- The compose database publishes `127.0.0.1:${POSTGRES_PORT:-}:5432`. An empty `POSTGRES_PORT` makes Docker select a free port on the loopback interface. `docker compose port postgres 5432` prints that host port.
- `bun test` starts the Bun test runner. It does not run the `test` script of `package.json`. `bun run test` runs the script. For that reason, the quickstart and CI (continuous integration) use `bun run test`.
- `web` is a separate Bun package with its own lockfile, `web/bun.lock`. `bun install --frozen-lockfile --cwd web` installs it from the root directory.

Listen address of the API (application programming interface), 2026-11-28 (T090):

- Since T090, `src/api/index.ts` passes `hostname` to `Bun.serve`. `HOST` sets the listen address, and an empty `HOST` gives `127.0.0.1`. `PORT` sets the port, and the default is `3001`. The start-up log line is `deep-sprinter API listening on` and then `server.url.origin`.
- Bun 1.4.4 without a `hostname` option binds each IPv4 interface. `ss -ltnH` shows `*:PORT`. `server.hostname` reports `localhost` in that case, so `server.url` does not prove the address of the socket.
- An empty `hostname` also binds each interface. A probe with `process.env.HOST ?? '127.0.0.1'` put the socket on `*` when `HOST` was empty. For that reason the entry point uses `||` and not `??`, and one configuration of the test has `HOST=''`.
- Bun 1.4.4 reads no variable `HOST` or `HOSTNAME` for `Bun.serve`. The entry point reads `HOST` itself.
- `server.url.origin` names the requested address in each form: `http://127.0.0.1:PORT`, `http://0.0.0.0:PORT`, `http://127.0.0.2:PORT`, `http://[::]:PORT` and `http://[::1]:PORT`.
- `tests/api.listen.test.ts` has 9 tests in 3 configurations: the default configuration, an empty `HOST`, and `HOST=127.0.0.2`. Each configuration proves three things: the start-up line, the answer of `/healthz` on the address of that line, and the socket table of the port. The test proves the start-up line and the socket table on Linux. Only Linux has `ss` and `127.0.0.2`, so the other platforms skip the tests that need them.

Test database, 2026-11-29 (T093):

- `.env.example` has a line for `TEST_DATABASE_URL` directly after the line for `DATABASE_URL`. The two variables take the same value: the Compose database of the quickstart.
- `bun run test` reads the variable from `.env`. It creates and drops its test databases on that server, so the machine needs no PostgreSQL server binaries.
- To use the server binaries of the machine, remove the line or set an empty value. The tests then start a throwaway cluster.

Typecheck, 2026-11-29 (T094):

- `bun run typecheck` at the root runs `tsc --noEmit` for `src`, `tests`, `spikes` and `eval`. Then it runs the typecheck of `web`.
- Before T094, the root command checked only the files of `src` and `tests`. It also checked two files of the spike, because `tests/persistence.test.ts` imports one of them.
- The two spike directories have their own `tsconfig.json` for editors: `./node_modules/.bin/tsc --noEmit -p spikes/absurd-coordinator/tsconfig.json` and the same command with `eval/spikes/tsconfig.json`.
- `include` of the root `tsconfig.json` names directories by hand. A new directory with TypeScript needs an entry there.
- `include` matches `.ts` files only. A file with another TypeScript extension is in the root check only when an included file imports it.
- `out/` in a spike directory is local trial output. The root typecheck does not read it.
- `bun test` runs the tests without a type check.

### Benchmark design

- Reuse Durable Researcher's evaluator and add an HTTP runner for Deep Sprinter. Keep report generation and grading as separate stages. The upstream revision passed 125 offline tests. [Evaluation harness](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval)
- Use DRACO and ResearchRubrics for development. Start with four local fixture cases, 12 fixed live tasks and 20 held-out release tasks. Pin the task IDs and judge. Choose the judge and release budget during the pilot. See the [benchmark research notes](/notes/deep-sprinter-benchmarks.md) for checked results and proposed task IDs.
- Update of 2026-12-01 (task T030): the evaluation harness in `eval/` is independent code that follows the behavior descriptions in section 7 of `docs/upstream-inventory.md`. The license decision of 2026-11-27 prefers independent code, and it keeps the stored outputs of the upstream repository out of this one. The HTTP runner is task T031. See `### Evaluation harness` under `## 2026-12-01` and [the research note](/notes/2026-12-01-t030-evaluation-harness.md).

### Speed and spend

- Use adaptive concurrency, evidence-based stopping and atomic budget reservations in the scheduler. Reuse the provider-attempt ledger for the API usage summary and benchmark export.
- Grok web search is an external comparison for web research. Compare X Search separately. The provider reports per-request cost for tokens and tool use. See the [run controls research notes](/notes/deep-sprinter-run-controls.md).

### Document extraction and computation

- Durable Researcher has PDF and Monty adapters. Deep Sprinter can use a page-aware document adapter and one data-only execution tool.
- A local Bun 1.4.4 probe with Monty 1.7.0 confirmed structured inputs and exact decimal output. See the [Monty research notes](/notes/deep-sprinter-monty.md).

### Local inference

- Keep generation and decisions independently configurable. A local inference profile keeps decisions, generation, verification and fallback on local endpoints. Retrieval uses its own adapter. [Local inference research](/notes/deep-sprinter-local-inference.md)

### Upstream inventory

Checked on 2026-11-27 at revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`. The [upstream inventory](docs/upstream-inventory.md) records the pin and each `spec.md` §10.1 path with its tests and treatment. It also records the `/v1` behavior and the evaluation baseline. The check was static. No upstream file was copied.

- The source repository is `steel-experiments/durable-researcher`. `nibzard/durable-researcher` is its fork. `spec.md` §10.2 states the reverse. Both serve the same commit.
- All 16 paths of `spec.md` §10.1 exist at the pin. The treatment on 2026-11-27 was reference only, except for the datasets. The decision of T003 on that day permits a copy or an adaptation with the attribution that it names. See [Decision of 2026-11-27](#decision-of-2026-11-27).
- The default harness through the upstream API is `campaign_pulses` for every depth. The deep case of the selector applies only to direct service calls.
- The upstream bearer key maps each caller to one owner, `default`. A foreign owner gets 404.

Differences between the upstream `/v1` behavior and the Deep Sprinter contract, for T009 acceptance 4. Each row of the table in inventory section 6.10 has one item here. The contract is `src/api/openapi.json`. Task T009 set each item on 2026-11-27.

- `depth`: upstream accepts `quick`, `standard` and `deep`. The contract accepts `quick` and `deep`. `standard` gives `400 bad_request`.
- `optimizeFor`: upstream accepts `quality`, `latency`, `cost` and `balanced`. The contract accepts `latency`, `balanced` and `quality`, with default `balanced`. `cost` gives `400 bad_request`.
- Omitted `harness`: upstream selects `campaign_pulses` for every `depth`. The contract keeps this rule and documents it. This deployment cannot run `campaign_pulses`, so an omitted `harness` gives `400 harness_unavailable`. With `optimizeFor` `latency` or `quality`, the upstream selector gives `fixed_team` or `redundant_fanout`. The error names the harness that the request selects.
- Harness that a deployment cannot run: upstream has no case. The contract adds the class `harness_unavailable` with status 400. `detail` names the harness and the fix. The members `harness` and `supportedHarnesses` are extension members. This deployment runs `massively_parallel` only.
- Unknown request fields: the upstream validator ignores them, and the upstream OpenAPI schema forbids them. The contract forbids them, as the upstream schema does. An unknown field gives `400 bad_request` with `Unknown field <name>`. The legacy fields `pulseDepth`, `mode`, `budgets`, `pulseMaxSources`, `clarify`, `stopWhenGoalMet` and `stopWhenExhaustedSources` are unknown fields.
- Unknown `/v1` route: upstream gives 400 `bad_request` with `Route not found`. The contract keeps this behavior. A path outside `/v1` gives `Unknown API version`. Before T009, the local stub gave a plain 404.
- Problem `type`: the contract keeps `https://durable-researcher.local/problems/<code>`. Each class has one `type`, one `title` and one status.
- Type of the 405 response: upstream uses the type and the title of `bad_request`. The contract has the class `method_not_allowed`. The response has the header `Allow`.
- Run status values: upstream uses `queued`, `running`, `paused`, `finalizing`, `completed`, `failed` and `cancelled`. The public `status` is `queued`, `running`, `finalizing`, `completed`, `partial`, `failed` or `cancelled`. The application statuses `researching`, `synthesizing` and `verifying` do not appear at the HTTP boundary. The member `phase` has the research phase.
- Event cursor: upstream uses a global event identifier. The contract uses the per-run `seq` of `spec.md` §8.2. The `after` semantics do not change: an exclusive lower bound on the event `id`.
- Event types: upstream stores lifecycle events only. The contract has the nine event types of `spec.md` §8.2 in one envelope.
- List runs: upstream has `limit` from 1 to 100 and no cursor. The contract keeps `limit` and adds `cursor` and `nextCursor`.
- Pause and resume: upstream has two actions. The contract does not have them, because the table in `spec.md` §8.3 does not list them. The paths give `400 bad_request` with `Route not found`.
- `pulses`, `tasks` and `artifacts`: upstream has three read endpoints. The contract does not have them.
- `DELETE`, `/v1/capabilities`, `/sources` and `/stream`: upstream does not have them. The contract requires them. `DELETE` gives 204, and a second request gives `404 not_found`.
- Replay of a create request: upstream restarts an inactive run. The contract does not restart a run. A replay with the same key and the same body returns the original run.
- Time and cost budgets per run: upstream stores them and enforces them for campaigns only. The contract lowers the preset limits with `harness.maxCostUsd` and `harness.maxWallClockMs`. The run returns the effective limits in `limits`.
- Authentication: upstream has one shared key and one owner. The contract keeps this boundary. The API compares a SHA-256 digest of the key with `timingSafeEqual`, and a 401 response has `WWW-Authenticate: Bearer`.

Other differences that the table does not list:

- `after` and `limit`: upstream parses a numeric prefix, so `after=12x` passes. The contract requires digits only. `12x` gives `400 bad_request`.
- `internal_error`: upstream returns the raw error message in `detail`. The contract returns the fixed text `Unexpected error` and writes the cause to the log.
- Run body: the contract has no `campaignId` and no `links.pulses`. It adds `phase`, `eventWatermark`, `findings`, `stats`, `limits`, `timings` and `coverage`. `usage` adds `reportedCostUsd` and `pendingReservationCostUsd`. Update of 2026-12-02 (T096): each run response has `usage`, `deadlineAt`, `limits`, `timings` and `coverage`, and the document requires them. The public `usage` has four sums: `reportedCostUsd`, `estimatedCostUsd`, `uncertainCostUsd` and `pendingReservationCostUsd`.
- Source: the contract has no `contentRef`.
- Pending operations: ten operations answer `501 not_implemented` until tasks T015 and T016 connect them to the service. The contract does not publish this class. Update of 2026-11-30 (T015): nine of the ten answer with the data of the research service. They answer `501 not_implemented` only when the handler has no research service. The stream waits for T016. Update of 2026-11-30 (T016): the stream answers with the events of the service. No operation answers `501 not_implemented` since T016. Each operation of a run answers `500 internal_error` when the handler has no research service.

Evaluation facts, for T030, T031, T032 and T043. The full data is in inventory section 7.

- The four `modegolden` tasks are placeholders. Upstream runs them with the real agent loop. No fixture path and no stored output exists.
- The benchmark runner sets a browse cache key that persists across runs. A timed-out child process is not stopped.
- The judge cache ignores the report content and the judge settings. A malformed judge response is stored as unmet.
- All 12 development tasks have a stored report. The per-task scores are in inventory section 7.5.
- Ten stored verdicts are parse failures that count as unmet. None of them is in the 12 development tasks.

### Upstream licensing and attribution

Checked on 2026-11-27. Commands, counts and open questions are in the [licensing research notes](/notes/deep-sprinter-licensing.md). The decision of T003 is in the part [Decision of 2026-11-27](#decision-of-2026-11-27) below.

- Upstream code has no license grant in writing. At revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840` the `README.md` ends with `## License` and the word `MIT` only. No `LICENSE`, `COPYING` or `NOTICE` file exists on any of the 21 branches. The `package.json` has no `license` field, and GitHub reports no license. [README](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/README.md#L350-L352) · [Package manifest](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/package.json) · [License endpoint](https://api.github.com/repos/nibzard/durable-researcher/license)
- No copyright holder is named. The source repository belongs to the `steel-experiments` organization ("Steel Labs"). GitHub user `nibzard` is the only contributor. `nibzard/durable-researcher` is a fork with an identical tree. [Source repository](https://github.com/steel-experiments/durable-researcher) · [Fork](https://github.com/nibzard/durable-researcher)
- The datasets are safe to use now. DRACO is under the MIT license with "Copyright 2026 Perplexity AI, Inc." [DRACO license](https://huggingface.co/datasets/perplexity-ai/draco/blob/ce076749809027649ebd331bcb70f42bf720d387/LICENSE). ResearchRubrics declares the MIT license on its Hugging Face card and in its GitHub `LICENSE` file. The copyright line in that file is a placeholder. [ResearchRubrics card](https://huggingface.co/datasets/ScaleAI/researchrubrics/blob/85de3115053d1453ed612caacf4a405edc1ad756/README.md) · [ResearchRubrics license](https://github.com/scaleapi/researchrubrics/blob/2dc80e2d4c38ddd80439517c259d93c6954b193f/LICENSE). Download both datasets from Hugging Face at the pinned revisions and keep the notices.
- The stored outputs stay out of this repository: 208 verdict files, 211 reports, 5 usage sidecars and the four `modegolden` tasks. The decision of 2026-11-27 made that rule. They are part of the upstream repository. [Verdicts](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/results) · [Reports](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/responses). Cite the published scores and read these files in place.
- Copying or adapting upstream code, prompts, tests or the evaluator is permitted since the decision of 2026-11-27, with the attribution that the decision names. Independent code written from the behavior is preferred. A root `LICENSE` file still waits for T083 in Milestone 4. Its default values are MIT, 2026 and `Deep Sprinter authors` (T088).
- Reading and citing upstream, and using the two datasets, are safe. Running the unmodified upstream checkout outside this repository for local benchmarking is also safe. Commit no stored output. Give each committed copy or adaptation the attribution of the decision.
- Three drafts that are not published are in `docs/attribution/`. They are a license text, an attribution notice and an inquiry to the upstream maintainer. Task T003 uses the inquiry. Task T083 uses the license and notice drafts.

#### Decision of 2026-11-27

T003 made the decision on 2026-11-27. The delegate of the operator made each point on that day under a written authorization of the operator, and the operator can overrule each one. The record is the section [Operator decision (2026-11-27)](/notes/deep-sprinter-licensing.md#operator-decision-2026-11-27) of the licensing research notes. The record is not legal advice.

- License grant. Deep Sprinter relies on the declaration in the upstream `README.md` as the license grant. The declaration is at revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`. So the license of the upstream material is MIT.
- Commercial redistribution is permitted under the MIT terms, with the attribution below.
- Attribution. Part 2 (variant B) of `docs/attribution/notice-draft.md` comes first, and then the full MIT license text. The notice names both repositories and the revision.
- Code, prompts, tests and the evaluator. A copy or an adaptation is permitted with that attribution. Independent code written from the behavior is preferred.
- Stored outputs. They stay out of this repository: 208 verdict files, 211 reports, 5 usage sidecars and the 4 `modegolden` tasks. Read them in place. Run the unmodified upstream checkout outside this repository for benchmarking.
- License of Deep Sprinter. The license, the year and the copyright holder are on T088 as default values for T083: MIT, 2026 and `Deep Sprinter authors`.
- Limits of the record. A line in a `README.md` is a weaker record than a license file with a copyright line, and the upstream owner can correct the declaration later. The inquiry to the upstream maintainer in `docs/attribution/upstream-inquiry-draft.md` is not sent. A written confirmation replaces this decision with written evidence.

### Hosted provider measurement

Measured on 2026-11-27 against the live endpoints with the script `eval/spikes/provider-throughput.ts` (task T004). The [provider throughput report](eval/reports/pre-m1-provider-throughput.md) has the results, the raw data and the request settings. The [provider research notes](/notes/deep-sprinter-provider-throughput.md) have the sources and the open questions.

Reasoning modes of `spec.md` §5.1 on the deployed model. The research model is Cerebras `qwen-3.8-27b` with the `system_fingerprint` `fp_ff5ec369fa997e38c79b`.

- The model accepts `reasoning_effort` `none`, `low`, `medium` and `high`. These are the four efforts of the `spec.md` §5.1 limits table. Each row of that table gave 12 valid answers of 12 with its completion budget.
- The model rejects `minimal`, `xhigh` and `max` with HTTP 400. The error message for an unknown value lists these three values, but the model does not accept them.
- Send `reasoning_effort` on each call. The provider does not require the field. The model page of the provider states that reasoning defaults to `high`. Without the field, 9 of 12 extraction answers stopped at the limit of 1,536 tokens.
- Reasoning tokens are completion tokens. They use the completion budget of the row.
- `enable_thinking`, `thinking_budget` and `preserve_thinking` give HTTP 400. `reasoning_format: "raw"` moves the reasoning into `content`, so the content is not valid JSON.
- An extraction call with `low` takes 575 to 626 ms at p50. It takes 710 to 933 ms at p95. This holds from 4 to 32 streams. Time to the first token is 279 to 349 ms at p50.

Structured output of `spec.md` §5.1 on the deployed model.

- `response_format` accepts `json_object` and `json_schema`. `json_schema` accepts `strict: true`, `strict: false` and an omitted `strict`, with and without a stream.
- Use `strict: true`. With `strict: false`, one answer broke a `minimum` constraint and one answer broke a `maxLength` constraint. The sample has one request per constraint.
- The root of the schema must be an object with `properties`. Set `additionalProperties: false` on the root and on each nested object. A nesting depth of 10 is accepted. A depth of 12 is rejected.
- The API accepts an enum, optional fields, number bounds, `anyOf` and `type: [string, null]`. It also accepts string `pattern`, `format`, `minLength` and `maxLength`. It also accepts array `minItems` and `maxItems`, and a local `$ref` with `$defs`.
- The API rejects `const`, `oneOf`, `allOf`, `nullable: true`, `if` and `then`. It also rejects `patternProperties`, `uniqueItems`, `minProperties`, `maxProperties` and `prefixItems`. It rejects an array without `items`, and a recursive or external `$ref`.
- Each schema keyword has one request in the sample. The report has the table of all 43 probes.

Capacity, errors and price.

- The token limit of the account bounds the throughput. The response headers report 150,000 tokens per minute. One extraction call uses about 1,120 tokens.
- At admission, the account reserves the prompt estimate plus the completion limit, up to 16,384 tokens. An omitted limit also reserves 16,384 tokens. Send a small `max_completion_tokens` on each call.
- A burst of 256 requests on 32 streams got 140 answers with HTTP 200 and 116 answers with HTTP 429. A 429 answer has the code `token_quota_exceeded` and `retry-after` of 59 or 60 seconds.
- A request that the API rejects after admission keeps its reservation. After three such requests, the account was full again about 18 seconds later. Validate the request fields and the schema on the client before a call.
- Jev answers arrive in 167 to 186 ms at p50 and in 180 to 250 ms at p95. The range covers the 17 measured groups and holds up to 32 streams. Without the four groups on 4 streams, the range is 174 to 186 ms at p50. At p95 it is 194 to 250 ms. The groups on 4 streams for judge and for score were faster: 173 / 200 and 167 / 180. A batch of three questions in one request has the same latency. T007 corrected the range on 2026-11-28.
- The live prices on 2026-11-27 are $0.99 per million Qwen input tokens and $1.49 per million Qwen output tokens. Jev costs $0.042 per million input tokens. These rates are 1.5 to 2 times the illustrative Qwen rates of `spec.md` §12.2.

Assumptions of `spec.md` that the measurement confirmed or showed as incomplete.

- Confirmed: each row of the limits table in `spec.md` §5.1 is sufficient for its role. Each row gave 12 valid answers of 12.
- Confirmed: `spec.md` §5.1 asks for constrained JSON output. The deployed model supports it with a strict schema and a stream.
- Confirmed: the provider uses the requested maximum completion tokens for admission, as `spec.md` §7.2 expects.
- Incomplete: `spec.md` §5.1 must require `reasoning_effort` on each call. The provider does not require the field, and a call without it truncates.
- Incomplete: `spec.md` §7.1 gives 32 research model calls in flight as an example. The account limit permits about 134 extraction calls per minute.

### Absurd coordinator spike

Measured on 2026-11-27 with the prototype under `spikes/absurd-coordinator` (task T005). The [spike README](spikes/absurd-coordinator/README.md) describes the protocol, the forced points and the commands. The [Absurd research notes](/notes/deep-sprinter-absurd.md) have the sources and the open questions.

Package and schema.

- The npm package is `absurd-sdk` 0.5.1. It is the `latest` version on 2026-11-27, and npm published it on 2026-10-20. The license is Apache-2.0. The package needs `pg ^8.0.0` and Node 18 or later. It runs on Bun 1.4.4. The spike adds `absurd-sdk` 0.5.1, `pg` 8.23.1 and `@types/pg` 8.23.1 as development dependencies. [npm registry entry](https://registry.npmjs.org/absurd-sdk/0.5.1)
- The npm package has no schema. Apply `sql/absurd.sql` at tag `0.5.1`, or run `uvx absurdctl@0.5.1 init --database URL`. Each method gives `absurd.get_schema_version()` = `0.5.1`. The spike keeps a copy of that file. Its SHA-256 is `9119e6ae8cee54e3aca5d98bb3279bded79e44cc82d02fdff83bbc95d6c7d0dc`. [Schema at tag 0.5.1](https://github.com/earendil-works/absurd/blob/0.5.1/sql/absurd.sql) · [absurdctl 0.5.1](https://pypi.org/project/absurdctl/0.5.1/)
- Apply the schema file once to each database. A second application fails with `function "current_time" already exists with same argument types`. One application creates only the table `absurd.queues`. Each queue adds the tables `t_`, `r_`, `c_`, `e_` and `w_` with the name of the queue.

Application programming interface (API) calls that work in 0.5.1. Each call runs in the test of the spike.

- Imports are named: `import { Absurd, TimeoutError, FailedTask, CancelledTask } from "absurd-sdk"`. The type definitions have no default export.
- `new Absurd({ db, queueName, log })`. `db` accepts a `pg.Pool` or a connection URL. One client serves one queue. A queue name has at most 57 bytes. `log` must have the methods `log`, `info`, `warn` and `error`.
- `createQueue(name)`, `registerTask({ name }, handler)` and `cancelTask(taskID, queue)`.
- `spawn(task, params, { queue, idempotencyKey, maxAttempts })` returns `{ taskID, runID, attempt, created }`. `bindToConnection(client).spawn(...)` runs in the transaction of that connection. A rollback leaves no task.
- `startWorker({ workerId, claimTimeout, concurrency, pollInterval, onError, fatalOnLeaseTimeout })` returns an object with `close()`. `fetchTaskResult(taskID)` returns the state and the result of a task.
- In a handler, `ctx.awaitEvent(name, { timeout })` sleeps until an event or a timeout. `ctx.sleepUntil(name, date)` and `ctx.sleepFor(name, seconds)` sleep until a time. `ctx.step(name, fn)`, `ctx.heartbeat()` and `ctx.taskID` also work.

Behavior of Absurd 0.5.1 that a coordinator design must know.

- An event name holds one payload. A second emit of the name changes nothing. A coalesced signal therefore needs a new event name for each wake generation.
- An event that arrives before the handler waits resolves the wait at once. The same invocation continues and writes a checkpoint.
- The timeout of `awaitEvent` is in whole seconds. A timeout throws `TimeoutError` and writes no checkpoint. Use `sleepUntil` for a shorter last wait.
- Each wait writes one checkpoint row. Each claim loads all checkpoint rows of the task before the handler starts. A `ctx.step` checkpoint does not bound this history. Only a new task starts without checkpoints.
- `ctx.step` numbers the names in each invocation: `name`, `name#2`, and so on. A replayed handler must call the same steps in the same order.
- An error that leaves a handler fails the run and uses one attempt. This includes an uncaught `TimeoutError`. The default of `maxAttempts` is 5.
- The lease of a claimed task ends at the claim timeout. Absurd then fails the run and uses one attempt. With a claim timeout of 2 seconds, a restarted process started its first invocation 2.09 to 2.22 seconds after a kill in 18 runs on two servers.
- `fatalOnLeaseTimeout` is `true` by default. It exits the whole process when one handler holds its claim for two times the claim timeout without a checkpoint or a heartbeat. The spike sets it to `false`.
- `ctx.heartbeat()` fails with `FailedTask` after Absurd failed the run. It does not check which worker holds the claim.
- Version 0.5.1 has no public run identifier, attempt number or wake reason on `TaskContext`. The private field `ctx.task` has them. The changelog on `main` lists `runID`, `taskName`, `queueName` and `attempt` on the task context as unreleased. [Issue 113](https://github.com/earendil-works/absurd/issues/113) · [Changelog](https://github.com/earendil-works/absurd/blob/main/CHANGELOG.md)
- The README on npm says: "this is an early experiment and should not be used in production." [npm package](https://www.npmjs.com/package/absurd-sdk)

Results of the spike. The claim timeout is 2 seconds and the poll interval is 0.1 second.

- `absurd-coordinator.test.ts` has nine tests, and 13 runs in a row passed. Seven scenarios kill the process with SIGKILL at one or two forced points and start a new process. In each scenario, every committed result applies once, and the run reaches a terminal state. With the final code of the review repair, 6 of 6 runs passed on a local cluster and 12 of 12 runs on the compose database of the quickstart.
- The completion transaction holds a share lock on the run row. The coordinator round holds an exclusive lock. With these two locks, no completion is lost. The negative control without the locks loses one signal. Only the deadline timer applies that result.
- A second process can take over a run while the first process stopped inside a transaction or between two statements. The stopped invocation writes nothing after the take-over. The spike fences each invocation with an epoch, and it renews the lease in the transaction that changes the epoch.
- A completion applied 97 ms after its commit on average, because the worker polls. The terminal round came 72 ms after the deadline. In the 18 runs with the final code, the mean was 96 to 104 ms, and the terminal round came 12 to 110 ms after the deadline.

Replay history. The run has 25 results. Both servers gave these rows.

| Coordinator style | Waits in one task | Coordinator tasks | Rows that the last wake loads | Rows loaded in total |
| --- | --- | ---: | ---: | ---: |
| One task, each round and each wait in `ctx.step` | Not limited | 1 | 74 | 950 |
| One task, a plain wait after each round | Not limited | 1 | 25 | 325 |
| A new task after each 4 waits | 4 | 7 | 4 | 61 |

Test database of the spike.

- `TEST_DATABASE_URL` names a PostgreSQL server on the same machine for the private database of the test. `bun run test` reads the variable from the `.env` file, and an exported variable has priority. With the variable, the test creates and drops its database on that server and needs no PostgreSQL server binaries. The compose database of the quickstart is one option. [Bun environment variables](https://bun.com/docs/runtime/environment-variables)
- The test refuses a server on another host before it connects. It reads the host with `pg`, so the `host` parameter of the URL and `PGHOST` cannot avoid the check.
- The cleanup of an interrupted test runs `spikes/absurd-coordinator/testing/drop-database.ts` with Bun. It needs no `psql`. `testing/pg.test.ts` has 36 tests since 2026-12-03: eleven for the private database and its cleanup, nine for the tests that follow a test which ends at its limit, and sixteen for the throwaway cluster. `bun test spikes/absurd-coordinator` runs 45 tests.
- The throwaway cluster has no Unix socket. A Unix socket path has a limit of 107 bytes in Linux. The directory of the cluster is under `SPIKE_TMPDIR` or `TMPDIR`. With the option `-k`, PostgreSQL 16.15 stopped with `FATAL: could not create any Unix-domain sockets` under a path of 281 characters. The test then failed after 20 seconds with `PostgreSQL is not ready: Error: connect ECONNREFUSED`. The helper now starts the cluster with `-c unix_socket_directories=`, and the tests connect through `127.0.0.1`. The cluster needs that option or `-k`. Without an option, PostgreSQL uses `/var/run/postgresql`, and the user of the test cannot write there.
- The helper stops the cluster with SIGINT, the fast shutdown of PostgreSQL. SIGTERM is a smart shutdown: the postmaster waits for each client. With two connected clients, the postmaster ran for more than 5 seconds after SIGTERM. With SIGINT, the postmaster and its 7 child processes ended in 54 milliseconds. The postmaster stops its children. Since 2026-12-02, the supervisor of the cluster sends SIGINT. When the postmaster does not stop in `STOP_MS` (10000 ms), the supervisor sends SIGKILL to the group of the postmaster. When a process of the cluster stays after the end of the postmaster, the supervisor sends SIGKILL to each process of the cluster. A process of the cluster is in the group of the postmaster, or it has the directory of the cluster as its working directory. The second rule is necessary: each child process of a postmaster of PostgreSQL is in a session and a group of its own, and it has the data directory as its working directory.
- When the cluster does not start, the helper stops it and removes its directory. The error has the last 20 lines of the log of the postmaster. The wait for the first connection ends at once when the postmaster ends. Before the change, a cluster that did not start gave an error only after 20 seconds. That error had only `ECONNREFUSED`, and the directory of the cluster stayed. Source: `/notes/2026-11-28-t101-throwaway-cluster-unix-socket.md`.
- `.github/workflows/ci.yml` starts a PostgreSQL 17 service and sets `TEST_DATABASE_URL`. The steps of the workflow passed in a local rehearsal in a clean checkout. GitHub Actions did not run the workflow on 2026-11-27. No run existed for the line of this run before 2026-11-29.
- On 2026-11-29, the workflow `CI` ran on GitHub Actions for commit `3be909a` of the line and passed at about 13:03 UTC (run 46265286039, job `verify` in 1 minute 25 seconds), after a push to `main`. The run for `be78a5e` (run 46265974798) also passed. GitHub Actions also ran the workflow for the bootstrap commit `0889907` on 2026-11-27 at 09:31:44 UTC (run 45974459889, `success`). The runs print one warning about `actions/checkout@v4` and Node.js 20. T026 owns that change. [First run](https://github.com/nibzard/deep-sprinter/actions/runs/46265286039). Record: `/notes/2026-11-29-push-to-main-ci-run.md`.
- Bun 1.4.4 prints no line for a test that passes. The lines `N pass` and `N fail`, the line `Ran N tests across M files`, and the exit code show the result of a run. A check that needs a `(pass)` line fails for each passing run.
- The private database has `synchronous_commit` off, as the throwaway cluster has. A commit then returns without a wait for the write-ahead log on the disk. With the setting `on`, one terminal round came 1954 ms after the deadline on a loaded machine, and the limit is 1000 ms. In the same hour, a monitor of the host disk measured fsync waits of 1.9 to 5.1 seconds, and the statement log of the database container showed a commit of 2680 ms. In a private test container with a delay of 1500 ms on each flush of the log, the deadline scenario gave these results. Without the setting, the terminal round came 5053 to 9536 ms after the deadline in 3 rounds. With the setting, it came 17 to 113 ms after the deadline in 6 rounds. With the setting, the two spike test files passed on that server. [PostgreSQL: synchronous_commit](https://www.postgresql.org/docs/current/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT)
- Absurd stores the result of a handler after the commit of its last round. A test that reads the state of a task must wait for the exit of the process. The test of the coalesced completions read the state too early in 3 of 6 runs on the compose database. It now waits for the exit of the node. Its assertions did not change.
- The tests of the private database have a limit that tolerates a stall of the disk. The cause of a long duration of one of these tests is the disk, and not a defect of the coordinator. Each `drop database` of a database that exists forces a checkpoint of PostgreSQL, and the statement waits for the end of that checkpoint. On 2026-11-28, three of these checkpoints took 32.019 s, 22.816 s and 12.455 s. One test then timed out after 30000 ms in 2 of 3 rehearsals of a plan check. `STALL_MS` in `testing/pg.ts` is 60000 ms. The limit of a test or of a hook is its base time plus 60000 ms for each of its statements that create or drop a database. The base time is 30000 ms for the tests of the private database, and 60000 ms for a test that starts a real cluster. The hooks of `absurd-coordinator.test.ts` have their old limit of 60000 ms as the base time. In an emulation of that stall on 2026-11-29, each checkpoint waited 60 s. The base revision failed 4 of 10 tests with the message `timed out after 30000ms`. The new limits passed 13 of 13 tests in 365 s. [Source of PostgreSQL 16, `dropdb`](https://github.com/postgres/postgres/blob/REL_16_STABLE/src/backend/commands/dbcommands.c#L1796-L1800)
- When a test ends at its limit, Bun 1.4.4 sends SIGTERM to each process that the test file started and that still runs. It prints `killed N dangling processes`. Before 2026-12-02, that process was the postmaster of a cluster of the file. SIGTERM is the smart shutdown of PostgreSQL. The server then refused each new connection with `the database system is shutting down`. When Bun exited before the body of the test ended, the directory of that cluster stayed. Since 2026-12-02, that process is the supervisor of the cluster, and it stops the cluster and removes its directory on that signal. Until 2026-12-03, the tests after a limit failed in many cases, because the cluster of `beforeAll` stopped also and the environment of the test at its limit stayed. T123 repaired that in `testing/pg.test.ts`. A hook `beforeEach` puts back the environment and the spies, and it starts a new cluster with a new name when the cluster of the file does not answer in 2 seconds. Each client of the helper has a listener for `error` (`clientWithErrorListener` in `testing/pg.ts`), because `pg` emits the error of a connection that ended, and Bun fails the test that runs at that moment when no listener is there. `registerCleanup` refuses a cleanup file that is gone. With one test at its limit and no stall of the disk, the base revision `df6d5e3` fails 5 tests after it (21 of 27 pass), and the tree of T123 fails no test after it (35 of 36 pass). The other files of tests that start a cluster in `beforeAll` have no such hook. Record: the evidence directory of T123, `/home/agent/.looper/deep-sprinter-49cacda9/runtime/task-005304739b4600af/work-00-session-0c509d74e655b4b1/evidence` (`limit.out`, `stall/m16.out`). Two experiments of 2026-11-29 show the signal and its effect. Records: `/notes/2026-11-29-t100-private-database-tests-disk-stall.md` and `/notes/2026-12-02-t107-cluster-stops-at-test-limit.md`. [PostgreSQL: Shutting down the server](https://www.postgresql.org/docs/17/server-shutdown.html)
- The supervisor of a throwaway cluster is a process of Bun that `fork` starts before `initdb`. A process of Bun needs 5 to 10 milliseconds before it runs its first statement, so it gets its handlers for signals after that time (30 samples). The supervisor of the patch of the Codex lane started after `initdb`. A test that ended at its limit in that window left the directory of its cluster in 11 of 39 runs. With the start before `initdb`, 0 of 46 runs left a directory. The supervisor gets no output stream of the test process: a tool that reads the output of a test through a pipe waits until each process with that pipe ends. At a request to stop, the supervisor sends SIGINT to the postmaster. After `STOP_MS` it sends SIGKILL to the group of the postmaster. After the end of the postmaster, it sends SIGKILL to each process of the cluster that stays. It exits with the status 0 when it removed the directory of the cluster, and with the status 1 when it did not. Then the helper stops the cluster itself. Bash gives a script that another script started with `&` SIGINT as ignored, and the trap of that script for SIGINT is not set. Record: `/notes/2026-12-02-t107-cluster-stops-at-test-limit.md`.
- Update of 2026-12-03, found in the work on T036: the test `when the supervisor gets a request to stop before the postmaster starts, the helper reports a cluster that does not start and removes its directory` has a race with that window (T124). Its false `initdb` reads the PID of the supervisor from `/proc` and sends SIGTERM at once. T124 saw 2 failures in 8 runs under an emulated stall of the disk. The same test failed in 1 of 4 completed runs of `bun run verify` on 2026-12-03, with no stall and under the load of the whole suite: the supervisor stopped with SIGTERM and an empty log. No file of the spike changed in that work. The test passed in 95 runs alone (35 with a load below 1, 40 with a load from 2.4 to 2.8, and 20 with a load from 3.9 to 23). The cause is still not verified by a probe. Record: `/notes/2026-12-03-t036-retrieval-repairs.md`.
- `create database` has the strategy `wal_log` on PostgreSQL 15 and later, and that strategy is the default. The server writes the template database block by block to the write-ahead log. It copies no file, and the creation forces no checkpoint. The strategy `file_copy` forces a checkpoint before and after the creation. A server before 15 has no strategy, and it copies the files. `createPrivateDatabase` sends `with strategy = wal_log` on PostgreSQL 15 and later. The clause has no parentheses: PostgreSQL refuses `with (strategy = wal_log)` with the code `42601`. In a probe with an emulated stall of 3 s on each checkpoint, the creation with `file_copy` took 6027 ms, and the creation with `wal_log` took 12 ms. [PostgreSQL: CREATE DATABASE](https://www.postgresql.org/docs/17/sql-createdatabase.html)
- When a statement fails after the throwaway cluster started, `createPrivateDatabase` stops the cluster with a fast shutdown and removes its directory. The error is the error of the statement. When the stop fails, the helper reports the reason on `console.error`. The error is still the error of the statement. Before 2026-11-29, the cluster stayed up with its directory in that case.
- `tests/persistence.test.ts` has the same limit for a stall of the disk since 2026-11-29. Its five tests that create a database with `createPrivateDatabase` have the limit `limitFor(3)`: `SLOW` plus three times `STALL_MS`, which is 240000 ms. The three statements are `create database`, the drop of a database that an interrupted run left, and the drop at `close`. The hook `beforeAll` has `SETUP + 2 * STALL_MS`, which is 300000 ms, and the hook `afterAll` has `SETUP + STALL_MS`, which is 240000 ms. In an emulation of that stall, with 60 s on each forced checkpoint, the base revision timed out after 60000 ms in its first test of this kind and ended with 5 pass and 78 fail of 83 tests. The new limits pass 83 of 83 tests in 366 s on the clusters that the file starts, in 366 s on PostgreSQL 16.15 and in 370 s on PostgreSQL 17.12 in Docker. With six databases that an interrupted run left on the server, each test waits two times and passes in about 120 s. Record: `/notes/2026-11-29-t106-persistence-tests-disk-stall.md`.
- The wait for the first connection of the test server, or of a new throwaway cluster, has the time of one stall of the disk since 2026-11-30. Before that date, the wait was 20000 ms. A server that runs can accept a connection late when the disk stalls. The check of Looper for T089 failed that way on 2026-11-30: the hook `beforeAll` of `tests/worker.test.ts` ended after 20083 ms, so the 87 tests of that file did not run. `READY_MS` in `testing/pg.ts` is `20_000 + STALL_MS`, which is 80000 ms. The helper runs its statements on the first connection that the server accepted, and it opens no connection between the wait and its statements. A hook or a test that calls `createPrivateDatabase` with the default wait has `READY_MS` in its limit, for example `READY_MS + limitFor(3)`. A hook whose base time already has the wait keeps its limit: for example `SETUP`, which is 180000 ms, for the hook `beforeAll` of `tests/worker.test.ts`. A server that stays absent gives its error after 80000 ms, and the error says to start the server or to unset `TEST_DATABASE_URL`. The base revision failed on a server that answers after 65000 ms (error after 21023 ms) and on a cluster that starts 65000 ms late (error after 30435 ms). With the new wait, the helper makes the database in the two cases. A test that makes the wait shorter keeps its limit: the option `readyTimeoutMs`, or a clock of `Date.now` that runs 80 times as fast. On 2026-11-30, `testing/pg.test.ts` had 25 tests: nine for the private database and its cleanup, and sixteen for the throwaway cluster, and `bun run test` at the root ran 34 spike tests. Record: `/notes/2026-11-30-t112-test-server-wait-disk-stall.md`.

Assumptions of `spec.md` §7.1 that the spike confirmed or showed as incomplete.

- Confirmed: a parent task sleeps until an event or a deadline. The coordinator wakes on the deadline without an event.
- Confirmed: Absurd has stable task keys. A repeated `idempotencyKey` returns the first task.
- Confirmed: a restarted coordinator reconstructs its run from committed state. The cursor and the wake generation are in PostgreSQL.
- Confirmed: durable execution is not exactly-once for side effects. A handler can run again after a crash.
- Incomplete: `spec.md` §7.1 asks to "coalesce worker-completion signals". An Absurd event holds one payload per name. The design needs one event name per wake generation. The completion transaction must hold a share lock on the run row.
- Incomplete: `spec.md` §7.1 asks to bound the replay history "via periodic continuation/state checkpoints". A state checkpoint does not bound the history. Each claim loads all checkpoints of the task. Only a continuation into a new task bounds it: 4 rows against 74 after 24 waits.
- Not needed for PostgreSQL writes: `spec.md` §7.1 asks for a transactional outbox wherever an enqueue and an application write cannot share a transaction. `bindToConnection` puts the spawn in the application transaction. An outbox is needed only for writes outside PostgreSQL.
- Missing in `spec.md` §7.1: a fence for a coordinator that lost its lease. `ctx.heartbeat()` does not check the holder of the claim.
- Missing in `spec.md` §7.1: each crash uses one attempt of the task, the claim timeout sets the recovery time, and `fatalOnLeaseTimeout` stops the worker process by default.

### Shared worker pools (T022)

Built on 2026-11-29 (task T022). The tests and the probes of T022 support the ten facts below. The mutation check of T022 did not run on its final code. The [research note](/notes/2026-11-29-t022-worker-pools.md) has the sources and the commands.

- One `Absurd` client serves one queue in each process. The five queues have the names of the five task types. A process makes a queue only when `absurd.list_queues()` does not have it, and under one advisory lock. `absurd.create_queue` runs `create index if not exists` on each table of the queue also when the queue exists. That statement takes a shared lock on the table. A process that starts while workers run can then deadlock with a worker (40P01). Measured on 2026-11-29: the old start gave 4 deadlocks in 200 rounds, and the new start passed 150 rounds with 0 failures.
- `ctx.awaitEvent` and `ctx.sleepUntil` of `absurd-sdk` 0.5.1 end the invocation when the event or the time is not there. Absurd starts the handler again at the wake. Each start is a new invocation: it takes the epoch, sends a heartbeat and reads the committed state. A handler keeps no state in a closure after its first wait.
- The coordinator goes on in a new task after 50 rounds. The count starts at the wake generation that the admission of the task stored. A count from the start of the handler never reaches the limit, because each wait starts the handler again.
- A wait puts the Absurd run to `sleeping`, and `absurd.extend_claim` then raises `Run "…" is not currently running in queue "…"`. That refusal is not an error of the database. The lease of the handler ends without a warning when a heartbeat meets it.
- A handler ends the record of its task before Absurd completes the task of its queue. A test that reads the state of Absurd waits for both.
- The branch job makes one passage for each search result. A result above 1,000 characters gives a source with no passage.
- A setting that a process gives to an SDK needs a test of the wiring. Each handler of the worker sends its heartbeats, so a run ends well with `fatalOnLeaseTimeout: true`, with a wrong timeout of a claim or with a wrong concurrency. A test reads the options that each worker got (`spyOn` on `startWorker` of the client).
- A close that reports an error must still end the connections of the process. The handle of the worker awaited the close of the pools and then the end of the pool. A rejection of the first call left the second out. The end is now in a `finally`.
- A handler that ends the run in one transaction must end its own record in that transaction. The reconciler closes each open record of an ended run with `run_terminal`. A record that the handler ends after its transaction is open for a pass of the reconciler in between. In the loops of the tests, it came one time in 90 runs.
- `bun test --bail` stops at the first test that fails and then runs no `afterAll` hook. The file of the tests of the worker cleans its processes in `afterEach`, so no process stays. Its private database stays on the server until the next run makes its own.

#### Repair of 2026-11-30 (T022, block G): a text that the store cannot keep

A followup of T015 reopened T022 on 2026-11-30 with one block: the repair of T015 made the HTTP adapter refuse U+0000, and the workers had the same defect on the path of the evidence. The research note is `/notes/2026-11-30-t022-evidence-batch-unstorable-text.md`.

1. The ledger keeps no text with U+0000 or a lone surrogate (`hasUnstorableText` in `src/research/evidence/text.ts`). The rule for a lone surrogate is the same rule. The contract accepts the two characters, so a text of a provider can have them.
2. In a batch, such a text is one rejection with the path of the value and the code `invalid_value`: the captured content of a source, a text of its snapshot, the text of a passage or of a candidate claim, or a member of a list. The passages of a refused source have no source (`unknown_source`), and a candidate claim with no other passage has no evidence (`evidence_required`). The other values of the batch are stored, and a second delivery of the task key gives `duplicate`. Before the repair, PostgreSQL refused the batch with `internal_error` (22021 or 22P02) and nothing was stored.
3. The limit of the contract comes before the rule (`too_big`). A link with U+0000 stays `invalid_url`. A plan with such a text is refused as a whole with `invalid_plan` and the path of the text.
4. PostgreSQL 16.15 writes U+FFFD in the place of a lone surrogate in a column of the type `text`. So `InMemoryRunStore` and the store on PostgreSQL disagreed before the repair: the ledger decides before the store now.
5. Each store keeps its own check before its first write: the memory store gives `StoreError` and PostgreSQL gives `PersistenceError`, with the code `invalid`.
6. The job of a branch gives the model no passage with such a text and no passage of a source with such a snapshot text. The result of a branch task has no such follow-up query, and notes with such a text give empty notes.
7. Update of 2026-11-30 (T022) on item 7 of the correction of T015 in the section "V1 HTTP endpoints": the defect of the workers on the path of the evidence is repaired. The writes that stay out are in the note: the records of a task through a direct call, the error of an attempt of a provider, the payloads of `publishEvents`, the topic of a run and the reason of a run.
8. `recordEvidence` gives each rejection of the ledger the location of its source in the batch that the caller delivered. Before, a rejection after a capture above the limit of the store named the smaller batch that the ledger saw.
9. `bun test --bail` runs no hook `afterAll`. In a revision before 2026-12-02, a test file that starts a private cluster in `beforeAll` left its server up when a stage bails. Since 2026-12-02 (T107), the supervisor of a throwaway cluster stops the cluster and removes its directory when the process of the helper ends. With `TEST_DATABASE_URL`, the private database stays on the server until the next run makes its own. A runner of mutants must stop a server that stays with the check of ownership of the cleanup of Looper.
10. A runner of mutants must bind each copy of the tree to one thread of the runner. A binding by the rank of a mutant lets two mutants change one file at the same time, and the report is wrong.

Update of 2026-12-01 (T022, blocks H and I): the tests of the cancellation and of the deadline of a coordinator. Verified on `absurd-sdk` 0.5.1 with `pg` 8.23.1 and `pg-pool` 3.14.0. The [research note](/notes/2026-12-01-t022-cancel-and-deadline-tests.md) has the sources and the checks.

- The claim of a task in Absurd proves that a handler has the task. It does not prove that the first heartbeat of the handler ended. The handler of the coordinator sends that heartbeat before `startTask` waits for the lock of the run row. A cancel of the task can come before that heartbeat or after it.
- The two orders give the same end. The reconciler closes the record with `cancelled`, the next task of the coordinator starts, and the run ends `partial`. The record is `running` in the first order. It is `queued` with `startedAt` null in the second order, also after the release of the lock.
- A test that cancels the Absurd task of a coordinator proves its order before the cancel. For the first order, a gate that counts the heartbeats of that task proves that the handler sent its first heartbeat, and `pg_blocking_pids` in `pg_stat_activity` proves that a session waits for the lock of the run row. For the second order, a closed gate holds the first heartbeat: the test cancels the task and then opens the gate. The helpers are `gateHeartbeatsOf` and `sessionsBlockedBy` in `tests/worker.test.ts`.
- With no worker of the jobs, the status `synthesizing` of a run without evidence lasts less than 60 ms. A test reads the state at the end of the run. The time of the record of the plan proves the wake by the timer: its `completedAt` is 0 to 1600 ms after the deadline of the research.
- `end()` of a pool of `pg-pool` 3.14.0 does not wait for the end of each connection. A connection that is still open receives the error `57P01` when the test server stops, and the pool gives that error to its listeners. An event `error` with no listener ends the process of the test. `testPool` in `tests/worker.test.ts` ignores that error.

### V1 API contract

Built on 2026-11-27 (task T009). `src/api/openapi.json` is the contract and the only source of the public types. `GET /v1/openapi.json` serves that file. It has 13 operations: `/healthz` and the 12 endpoints of the table in `spec.md` §8.3.

Decisions for the open items of inventory section 9:

1. An omitted `harness` gives `campaign_pulses` for every `depth`, as upstream. A deployment that cannot run that harness answers with `400 harness_unavailable`. The contract states the rule in the request schema and in its introduction.
2. The upstream `resume` action does not check the prior status. Deep Sprinter does not keep this behavior. `/v1` has no `pause` and `resume`. A later `resume` operation must check the prior status.
3. A replayed create request restarts an inactive run upstream. Deep Sprinter treats this as a defect. A replay with the same key and the same body returns the original run and starts no work. A new run needs a new key.
4. The public `status` has one value for a run at work: `running`. The application status `researching` maps to `running`. The statuses `synthesizing` and `verifying` map to `finalizing`. The contract adds `partial` and never returns `paused`.
5. The API does not accept the `standard` depth and the `cost` goal. `spec.md` §8.3 maps Fast and Deep to `quick` and `deep`, and it gives three values for `optimizeFor`.

Values that the contract keeps from upstream (inventory sections 6.3 to 6.8):

- `after` is an exclusive lower bound on the event `id`. It is a non-negative integer, and omitted or empty means 0.
- `limit` is an integer from 1 to 100, and the default is 20.
- `Idempotency-Key` is required, is trimmed and has at least 8 characters. The same key with a different body gives `409 conflict`.
- Order of the checks of a create request: media type (415), JSON syntax (400), body (400), `Idempotency-Key` (400).
- A create response is 202 with a relative `Location` and `Retry-After: 5`. Finalize gives 200 with the report. Cancel gives 200 with the run.
- An unknown route below `/v1` gives 400 `Route not found`. The API key check comes first.
- Problem `type` is `https://durable-researcher.local/problems/<code>`. `instance` is the request path. The media type is `application/problem+json`.

Error classes of the contract: `bad_request` 400, `harness_unavailable` 400, `unauthorized` 401, `not_found` 404, `method_not_allowed` 405, `conflict` 409, `unsupported_media_type` 415 and `internal_error` 500.

Layout:

- `src/api/openapi.json` is the contract. It is a hand-written file. No builder and no snapshot exist.
- `src/api/router.ts` has the list of the operations. It matches a request to one handler. It answers the unknown route, the unknown API version and the 405 problem.
- `src/api/schemas.ts` validates the create request, the `Idempotency-Key`, `after` and `limit`. The validators are hand-written, because Zod is not installed at this revision (task T008 is blocked).
- `src/api/problems.ts` has the error classes and writes the RFC 9457 body.
- `src/api/auth.ts` has the bearer key boundary. The key is in the variable `DEEP_SPRINTER_API_KEY`. Without a key the API is open, and the owner is `default`. In production, a missing key refuses each request with 401.
- `src/api/routes.ts` has one handler for each operation. `/healthz`, `/v1/openapi.json` and `/v1/capabilities` are complete. Each other handler validates the request and then answers `501 not_implemented`. Correction of 2026-11-30 (T015): nine handlers answer with the data of the research service, and they answer `501 not_implemented` only when the handler has no research service. `/v1/capabilities` returns the capabilities of the service when the handler has a service. Only the stream always answers `501 not_implemented`. Correction of 2026-11-30 (T016): the stream answers with the events of the service. No operation answers `501 not_implemented` since T016, and the class is gone from `src/api`. A handler that has no service answers `500 internal_error`.

Evidence:

- `tests/api.openapi.test.ts` has 37 tests. They check the structure of the document, each endpoint of the table, the parity of the document with the router, the error classes, the authentication and the request rules. A request that follows the document reaches the handler of each operation.
- The test reads the contract through HTTP and through the document. From `src/api` it imports only `createApiHandler` with the options `apiKey` and `environment`, `API_OPERATIONS`, `PROBLEM_STATUS`, `ProblemError` and `problemResponse`. It does not import the request validators. For that reason it stays green when tasks T015 and T016 connect the handlers and change the validators. It also tolerates the removal of the class `not_implemented`. Update of 2026-11-30 (T016): the class is gone from `src`, and the document has no `501`.
- 25 deliberate defects in the contract and in the code each made at least one test fail. Examples are a removed header, a changed limit, a removed operation and a plain 404 for an unknown route.
- One defect is not in that count: a changed default of `limit`. No test can see the default before a handler returns a page. Task T015 must prove the defaults through HTTP. T015 proved the defaults on 2026-11-30, in `tests/api.http.test.ts`.
- The official OpenAPI 3.1 schema (version 2022-10-07) reports no error for the document. Each example agrees with the schema next to it. The check used Python `jsonschema` 4.10.3 in isolated mode on 2026-11-27. [OpenAPI 3.1 schema](https://spec.openapis.org/oas/3.1/schema/2022-10-07)
- `tsc --noEmit` passes.

Staging of the run type. Five members of `ResearchRun` are optional: `usage`, `deadlineAt`, `limits`, `timings` and `coverage`. The service returns their data in task T025. The adapter omits a member until the service has its data. It does not return a zero or a placeholder. Update of 2026-11-30 (T015): each run response has `limits`. The other four members wait for T025. Done on 2026-12-02 (T096): create, get, list and cancel return the five members from the snapshot of the run. The five members are required in `ResearchRun`, and no member of `ResearchRun` is optional. A queued run has `deadlineAt` `null`. The coverage counts are zero before the run has a plan. See the section "Budget data of a run in the responses of `/v1`".

Work for later tasks:

- T014 (done on 2026-11-29): the run snapshot must return the effective configuration (`topic`, `depth`, `optimizeFor`, `harness`). `params` is a required member of `ResearchRun`, and events do not carry these values. The request hash of the idempotency key covers the same values.
- T015 (done on 2026-11-30): replace each `throw notImplemented(...)` in `src/api/routes.ts`, except the stream. Pass `principal.ownerId` to each service call. Map the application statuses to the public `status`. Read `stats` and `phase` from the events up to `eventWatermark`, so that the snapshot stays consistent. Map the typed error for an unavailable writer mode to `harness_unavailable`. Prove the defaults through HTTP: `limit` 20, `depth` `quick`, `optimizeFor` `balanced` and a trimmed `topic`. Keep `tests/api.openapi.test.ts` green when the contract changes. The planned write paths of T015 do not contain that file. Update of 2026-11-30 (T016): the function is gone from `src`, with the class. Update of 2026-12-02 (T096): the adapter reads `phase` and `stats` from the snapshot of the run. It no longer reads the events for them.
- T016: implement the stream as the document describes it. Each frame has the lines `id:` and `data:` and no `event:` line. `after` wins over `Last-Event-ID`. The stream is the last pending handler. Remove the class `not_implemented` and the function `notImplemented` with it. The planned write paths of T016 do not contain `tests/api.openapi.test.ts`. Done on 2026-11-30 (T016): the stream is in `src/api/stream.ts`, and the class and the function are gone from `src`. No operation answers `501` since T016. The section "V1 event stream" states the result.
- After T015 and T025: return `usage`, `deadlineAt`, `limits`, `timings` and `coverage` in each run response, and make the five members required. No task after T025 has `src/api` in its planned write paths. `GET /v1/capabilities` must also return the capabilities of the service (acceptance 7 of T025). At this revision the handler returns the constant `DEFAULT_CAPABILITIES`. Correction of 2026-11-30 (T015): the item waits for T025 for four members: `usage`, `deadlineAt`, `timings` and `coverage`. Each run response has `limits` since T015. `GET /v1/capabilities` returns the capabilities of the service when the handler has a service. Done on 2026-12-02 (T096): the five members are in each run response, and the document requires them. A test in `tests/api.http.test.ts` compares the five members and the capabilities with the values that the service gave.
- T026: the README and `.env.example` must document `DEEP_SPRINTER_API_KEY`. Acceptance 4 needs a JSON Schema validator for OpenAPI 3.1 in `bun test`. The package has no dependency for it.
- T027: import `src/api/openapi.json` to derive the client types.

Open questions:

- The test suite has no JSON Schema validator, because the package has no dependency for it. `bun test` does not compare the examples of the document with their schemas. Task T026 needs this check for its acceptance 4.
- Stream behavior through the deployment proxy is open. See the [API architecture research notes](/notes/deep-sprinter-api-architecture.md).
- The Zod schemas of task T008 and the document describe the same public types. No test compares the two. Update of 2026-11-30 (T015): three tests in the block "published OpenAPI document" of `tests/contracts.validation.test.ts` compare the members of each public response type with the members of the document. The same tests prove that the shared objects of a public run are the schemas of the service. The other schemas of T008 are not the subject of these tests.

### Verify command

Built on 2026-11-28 (task T099). `bun run verify` runs steps 1 to 4 of the quickstart on a copy of the tree, with one private PostgreSQL server. The [README](README.md#verify-command) describes the command. `tests/verify-script.test.ts` runs `bash -n` on the script, so `bun run test` detects a syntax error of the script.

Cause of the task:

- Each plan of Looper had a new check script. The planner of Looper has the tools Read, Glob and Grep only, so it cannot run `bash -n` on its script.
- The fifth plan of the run had a script with a Bash syntax error. The sixth plan, `plan-9fc98fc847b989db`, had `\n` in the place of each line break, and its content had errors.
- A check with such a plan stopped before it tested a result. The run lost about one hour each time: one repair attempt and one new planning pass.

Rule:

- When the repository has a verify command, a plan returns the short command `bun run verify`. A plan writes no script for the checks of the repository.

Runs of the two modes on the tree of this result, on 2026-11-28. The times are in UTC. After each run, no container, no cluster and no process of the script remained.

- Docker Compose: start 04:59:21 UTC, duration 49.7 seconds, exit status 0. `bun run test` reported 520 pass and 0 fail.
- Private cluster, with a file named `docker` that exits with status 1 first in `PATH`: start 05:00:12 UTC, duration 47.1 seconds, exit status 0. `bun run test` reported 520 pass and 0 fail.

Update of 2026-11-30 (task T105, [note](/notes/2026-11-30-t105-verify-failed-test-messages.md)). When a step of `bun run verify` fails, the script prints the names of the failed tests, the 40 last lines of the log of the step, and a section with the message of each failed test. Bun 1.4.4 prints that message at the point of the failure, before the line `(fail)`, so the end of the log did not have it. The section stands before the last line `FAIL:`.

- One block for each failed test: its line `(fail)`, the line `error:` (or `TypeError:`, `ProviderError:` and so on), the other lines of the message, and its last two lines of position. A difference has its changed lines, and no context line.
- Limits: 12 lines and 1,600 bytes for a test, 240 bytes for a line, 25 tests, 300 lines in all. So the line `FAIL:`, the heading and one block fit in the context of Looper (24 lines and 2,048 bytes).
- A test or a hook that reached its time limit has its line of Bun after its line `(fail)`.
- Bun lists the failed tests again at the end of a run of many tests. Each test has one block in the section, and its name comes one time in the list of the names.
- When each test passes, the output of the command does not change.

### Contract validation

Built on 2026-11-28 (task T008). `src/service/validation` has the runtime schemas of the public contracts. The schemas use Zod 4.6.7. They validate:

- the create-run payload with the `massively_parallel` harness
- the run snapshot and the capabilities
- the `FindingCard` with its six `Visual` kinds
- the nine `RunEventPayload` types
- the source snapshots and the report artifacts

Layout:

- `limits.ts` has `CONTRACT_LIMITS`, with each upper bound of a public value in one place. It imports nothing, so a domain module can read the limits without Zod.
- `primitives.ts` has the rules that more than one schema uses: required text, identifiers, date-times, counters and source links.
- `schemas.ts` has the contract schemas. `CreateRunPayloadSchema` is the create-run payload. `CreateRunInputSchema` adds the idempotency key.
- `errors.ts` has `parseContract`, `safeParseContract`, the class `ContractValidationError` and the list `CONTRACT_ISSUE_REASONS`.

Decisions:

- The schemas are at the boundary of the service. No domain module imports them.
- Each public object is a strict object. A key that the contract does not define gives the reason `unrecognized_keys`. A plain object in Zod removes an unknown key without an error.
- Each error has the members `path`, `reason` and `message`. `reason` is one of the 14 codes of `CONTRACT_ISSUE_REASONS`. `parseContract` throws a `ContractValidationError` and no error of Zod.
- An unknown `kind`, event `type` or harness `type` gives `invalid_discriminator` at that path. A discriminated union in Zod makes this rule.
- A table row with another cell count than the column count gives `row_width_mismatch`. A provenance grid with another row count than the table gives `provenance_shape_mismatch`.
- A chart point value and a metric value must be a number of JavaScript Object Notation (JSON). A numeric string, a not-a-number value (`NaN`) and `Infinity` give `invalid_type`.
- Text lengths count Unicode code points, not UTF-16 code units. Zod, JSON Schema `maxLength` and PostgreSQL `char_length` count in the same way. One emoji is one character.
- Required text must have one visible character. Whitespace, control and format characters do not count. An empty table cell and an empty report delta are valid.
- A source link is an absolute `http` or `https` URL (Uniform Resource Locator) without an embedded user name or password. Another scheme gives `unsafe_uri_scheme`. The schema does not use `z.url()`: that function accepts `javascript:`, and it removes tab and newline characters before it parses.
- A date-time is ISO 8601 with `Z` or an offset, such as `2026-11-27T18:07:00+05:30`.
- `CreateRunPayloadSchema` requires `depth` and `harness`. The Hypertext Transfer Protocol (HTTP) adapter of the `/v1` contract applies the defaults of a create request before it calls the service.
- Zod reports a missing enum as `invalid_value`, and a missing key of another type as `invalid_type`. A code of Zod that the contract does not use becomes `invalid_value`.

Evidence:

- `tests/fixtures/contracts.ts` has a valid fixture for each card kind, each event type and each other contract object.
- `tests/contracts.validation.test.ts` has 276 tests. Types in that file make `bun run typecheck` fail when a schema and its TypeScript type drift apart.
- A sweep in that file applies each rule to each member of each fixture. It covers an unknown key, text over the longest limit, text without a visible character, a numeric string, `NaN`, `Infinity`, `null`, an unsafe scheme and a date-time without a time zone. The tests name the exceptions: the report delta and the table cells.
- A test compares the schemas with `src/api/openapi.json`. It checks the visual kinds and their members, the event types and their payload members, the card and its sources, the harness, the capabilities and 13 closed sets. It does not compare bounds, because the document has no bounds. This closes the open question of the section "V1 API contract" on this topic.
- A mutation check removed one rule at a time from the schemas. Each of the 83 changes made at least one test fail.
- `bun run typecheck` and `bun run test` pass.

Work for later tasks:

- T014 (done on 2026-11-29) and T025: change the schema, the fixture and the test in one change when `RunSnapshot` gets a member. Validate the result of a use case with `parseContract` before the service returns it. T014 changed the three together for the effective configuration of the snapshot, and each use case validates its result before the service returns it. T025 does the same for the budget members.
- T015: apply the defaults of a create request before `CreateRunInputSchema`. Map a `ContractValidationError` to `400 bad_request` for a request and to `500 internal_error` for a response.
- T013: each column of PostgreSQL must accept at least the limit of `CONTRACT_LIMITS`. One code point is one character for PostgreSQL.
- T017: `url` and `canonicalUrl` of a fixture source and of a local corpus source must be an absolute `http` or `https` URL. A path or a `file:` URL does not pass.

Open questions:

- The schemas do not cover the types that only the document has, such as `ResearchRun` and the problem types. The HTTP adapter maps these types by hand.
- `web/lib/render-catalog.ts` has a second copy of the visual kinds. Task T027 requires that the client imports only client code and public contract types. No test compares that copy with the schemas or with the document.

### Parallel search adapter

Built on 2026-11-28 (task T019). Validated on the live application programming interface (API) of Parallel on 2026-11-29 (task T021). `src/providers/parallel` has the default broad `SearchProvider` adapter for Parallel (spec.md §4.4). The adapter is for excerpts first: `search` gives snippets, and `extract` gives the full content of known links. The validation made 872 calls to the live API in 10 runs, from 21:28 to 22:08 Coordinated Universal Time (UTC). Each fact below states its source. "Documentation" is a page of Parallel read on 2026-11-29. "Live" is a call of that day. The [research notes on the adapter](/notes/2026-11-28-t019-parallel-search-adapter.md) and [the research notes on the live validation](/notes/2026-11-29-t021-parallel-live-validation.md) have the sources, the commands and the open questions.

Layout:

- `src/providers/parallel/index.ts` has `createParallelSearchProvider(options)`. The options are `apiKey` and `configuration`, and the optional `ledger`, `now` and `fetch`.
- `src/providers/parallel/contract.ts` has `ParallelConfigurationSchema`, `DOCUMENTED_PARALLEL_CONFIGURATION`, the schemas of the two answers, and the change of an answer to the types of the port.
- `src/providers/parallel/http.ts` has the rules that depend on the Hypertext Transfer Protocol (HTTP). They are the code for a status, the delay of the header `retry-after`, and the values of the configured headers. They are also the text of an error answer, and the removal of the key from a message. The adapters of Cerebras and of Jev import them.
- `src/providers/errors.ts` has the codes `provider_rejected`, `authentication_failed`, `rate_limited` and `provider_unavailable`, and the member `retryAfterMs` of `ProviderError`.
- `src/providers/requests.ts` gives the mode of a search request to the adapter: `fast`, `deep` or no mode.
- `tests/fixtures/parallel` has 29 files. 22 are answers of the live API of 2026-11-29. 7 are built: 6 from the documentation of 2026-11-28, and `search-refused-results.json` from the documentation of 2026-12-01 (T036). The member `source` of each file states the origin of the answer. `tests/providers.parallel.test.ts` has 140 tests (2026-12-03). No test reaches a network.

Decisions:

- The adapter has `search(request, context)`, `searchWithCounts(request, context)` and `extract(request, context)`. spec.md §4.4 makes provider-managed extraction the default in V1, so extraction sits behind the `extract` port of the same adapter. `searchWithCounts` is the search of 2026-12-03 (T036). It gives a `SearchOutcome`: its `results` are those of `search`, and its `refused` is the number of pages of the answer that give no result.
- Each call goes through `createProviderCaller`. The caller ends the call at the earlier one of the deadline of the stage and the limit of the adapter. The limits are 15 seconds for a search and 60 seconds for an extraction, and both are configuration. The adapter does not retry.
- A search request has `search_queries` with one entry, the query of the request. It has `mode`, and `advanced_settings.max_results` only when the request states a maximum. It has no `objective`. The live API accepts this form.
- The request states at most `limits.queryChars` code points of the query, and that limit is 200. The live API uses only the first 200 code points of a query and cuts the rest. Before 2026-11-29, a query above `limits.queryChars` gave `invalid_input`. Now the adapter cuts the query, and the port refuses a query only above its own limit of 4,000 code points.
- The mode `fast` of the port maps to the mode `fast` of the provider, and `deep` maps to `advanced`. A request without a mode takes `fast`. Both names are configuration, as are the two endpoints, the prices, the limits, the two time limits and the names of the headers. `DOCUMENTED_PARALLEL_CONFIGURATION` states the values of the documentation and of the live API of 2026-11-29, and a test pins each value.
- An extraction request has `urls` and `advanced_settings.full_content: true`, because the provider gives full content only on request.
- A maximum of results above `limits.maxResults` becomes that limit. The live API reduced 21 and 50 to 20 and stated a warning. So the reservation of a call covers no more results than the service returns.
- A page of a search answer gives no result in two cases. The page has no excerpt text, or its link is one that the contract refuses. The other results of the answer stay. Before 2026-11-29, a refused link failed the whole call with `invalid_response`. The part "Links that the contract refuses" states the count and the reason of this decision. Since 2026-12-03 (T036), `searchResultsOf` also states the number of these pages in `SearchOutcome.refused`. Before that date, the count `refused` of the retrieval policy stayed at 0 with the adapters of Parallel and of Exa, because each dropped the page before the policy could count it.
- The excerpts of the page make one snippet, and a blank line separates them.
- The publication date is the first instant of the day in UTC. It is present only when the provider states a day that exists in the form `YYYY-MM-DD`. Each other value means that the day is not known.
- The title is the title of the provider. Each run of whitespace becomes one space, and the whitespace at the ends is removed. Then the title is cut to 300 code points. A page with no title that the contract permits gets the host of its link, with the port of the host. Since 2026-12-03 (T036), a title with U+0000 or with a lone surrogate also gives the host of the link, because the store cannot keep that text. The rule is `hasUnstorableText` in `src/research/evidence/text.ts`. `createSourceSnapshot` applies it to each capture type, so a snapshot never has a title that the ledger refuses.
- A page of an extraction answer gives a snapshot `full_content` when it has full content, and a snapshot `search_excerpt` when it has only excerpts. A page without text gives no snapshot, and so does a page with a link that the contract refuses. Since 2026-12-03 (T036), the content has no markup of an image. A page whose full content is only a description of an image gives no snapshot, and `unreadLinksOf` states `no_text` for its link. The function is `pageContentOf` in `src/providers/parallel/contract.ts`.
- The provider states no price in its answer. So each call states an estimate from the price list. For a search, the estimate is the price of the mode and the price of the results of the answer above the included results. For an extraction, the reservation before the call counts each link of the request. The estimate after the call counts the pages of the answer, because `usage` counts those (live). The ledger gets the reservation before the call and the estimate after it. A call that was sent and failed keeps an `uncertain` charge of the amount of its reservation.
- `httpFailureCode` gives the code of a status. A 429 gives `rate_limited`, 401 and 403 give `authentication_failed`, 408 gives `timeout`, a 5xx and a failed connection give `provider_unavailable`, and each other 4xx gives `provider_rejected`. Of these codes, only `rate_limited`, `provider_unavailable` and `timeout` are retryable (spec.md §7.2).
- The adapter reads the header `retry-after` of each answer with a status that is not a success. A number of seconds or an HTTP date gives the member `retryAfterMs` of the `ProviderError`, in milliseconds. The adapter does not wait. The record of an attempt in the ledger has no member for the delay, so a scheduler reads the delay from the error.
- `ProviderAnswer` has no member for the quota and the rate-limit headers. So the adapter keeps the headers of the last answer in `lastHeaders()`: `operation`, `status`, `rateLimit`, `quota` and `retryAfterMs`. The result is `undefined` before the first answer. A call that reached no answer keeps the state of the last answer.
- `DOCUMENTED_PARALLEL_CONFIGURATION` has `headers.rateLimit: []` and `headers.quota: []`, because the live API sent no such header in 872 answers. So `lastHeaders()` gives two empty records for Parallel. A configuration can name a header, and the adapter reads it when the provider starts to send it. A name has no case.
- The adapter sends the key in the header `x-api-key` and states it nowhere else. Each message of an error removes the key when text from outside contains it, because a provider can state a key that it refuses.
- The key must have 1 to 4,096 visible characters of American Standard Code for Information Interchange (ASCII), and no space. The client of the runtime refuses another character, and it removes a space at an end. The rule is `ApiKeySchema` in `src/providers/http.ts`. The adapters of Cerebras, Jev, Parallel and Exa share it since 2026-12-03 (T036). The worker checks the key of the deployment with the same rule before it makes an adapter, so the worker refuses no key that an adapter accepts.
- The message of an error states the status and the message of the body. For a 422, the message also states the location and the message of the first three errors of the validation, and the reference of the answer.
- The schemas of the answers ignore a member that the documentation does not name. They refuse a known member of another type. An answer of another form gives `invalid_response`, and `detail` names the first member with a problem.
- The body of an error answer can be unreadable. The call then fails with the code of its status, and the message of the error names the status. A successful answer whose body does not arrive makes the call fail with `provider_unavailable`.
- A malformed option of the construction gives `adapter_error`. The error has the operation `configure` and `sent: false`, and its message names the option.
- More links than `limits.urlsPerExtract` give `invalid_input`. The adapter sends nothing in that case.

The contract of Parallel as the live API stated it on 2026-11-29. Each item is a verified finding of that day, unless it states "documentation".

- The endpoints are `POST https://api.parallel.ai/v1/search` and `POST https://api.parallel.ai/v1/extract`. The key goes in the header `x-api-key`. [OpenAPI document](https://docs.parallel.ai/public-openapi.json)
- A search request needs `search_queries`. It is a list of 1 to 5 queries. An empty list or a query of only spaces gives 422. The service uses the first 5 entries of a longer list and states a warning. A request with only `objective` gives 422. [Search best practices](https://docs.parallel.ai/search/best-practices)
- The service uses only the first 200 code points of a query. It cuts the rest and states the warning "1 of 1 search_queries were truncated to the maximum allowed length of 200 characters." A query of 201 code points gets the warning, and a query of 200 gets none. The limit counts code points and not bytes. A query of 190 code points with emoji had 310 bytes and got no warning.
- `objective` is optional and has at most 5,000 characters. A value of 5,001 characters gives 422.
- `mode` is `turbo`, `fast`, `basic` or `advanced`. Without a mode, and with `null`, the service uses `advanced`. Another name gives 422.
- `advanced_settings.max_results` is above 0, and 0 gives 422. The default is 10 and the cap is 20. A value above 20 gives 20 results and the warning "Reducing max_results=21 to 20." [Search modes](https://docs.parallel.ai/search/modes) and [advanced search settings](https://docs.parallel.ai/search/advanced-search-settings)
- The service refuses a member that it does not name, with 422.
- The service accepts a repeated query, an empty second entry of `search_queries`, spaces around a query and a query in capital letters. `advanced_settings.location` with an unknown code is ignored with a warning. `client_model` changed no link.
- A `session_id` in a request comes back in the answer. Without it, `session_id` is `session_` and `search_id` is `search_`, each followed by the value of the header `x-request-id`.
- A search answer has `search_id`, `results`, `warnings`, `usage`, `metadata` and `session_id`. `metadata` was `null` in each of the 810 answers with 200, and the OpenAPI document does not name it. `warnings` is `null` or a list of `{type, message, detail}`.
- A page of the answer has exactly `url`, `title`, `publish_date` and `excerpts`. Each of the 3,077 pages had one excerpt, and no page had an excerpt without text.
- `publish_date` is a day in the form `YYYY-MM-DD` (2,172 pages) or `null` (905 pages). The member was never absent, and it had no other form.
- `title` was never `null`, absent or blank. 91 titles had whitespace at an end, 81 had a run of whitespace inside, and 208 had a non-breaking space.
- `usage` is `[{"name":"sku_search","count":1}]` for one request. The count is 1 also when the list has 3 or 6 queries. An answer with more than 10 results adds `{"name":"sku_additional_search_results","count":N}`. N is the number of results above 10. A result that the request asked for and that the answer does not have is not counted. A request for 20 results gave 18 results and stated 8.
- The number of results is 10 by default and 20 at most. An answer had 18 or 19 results when the service found fewer for a request of 20. No answer had no result, also not for a query of nonsense words.
- `max_chars_total` is the budget of excerpt characters for the whole request, and the adapter sends no value. The default gave about 25,000 characters to an answer of 10 results in `fast` and in `basic`. It gave about 15,000 in `advanced`. In `turbo`, it gave 7,800 to 10,100 characters for 14 of 20 queries and about 24,900 for the other 6. An answer of 20 results got the same budget as an answer of 10. With 5 results, each result got about 5,000 characters. An explicit 5,000 gave 4,985 characters. An explicit 100,000 gave 66,956 characters in `fast` and 59,362 in `advanced`.
- An extraction request needs `urls`. The documentation states at most 20 links. The live API accepted a request of 22 links, gave 22 pages and stated no warning about the number of links. No request had exactly 21 links. [Advanced extract settings](https://docs.parallel.ai/extract/advanced-extract-settings)
- The request of the adapter has no `objective` and no `search_queries`. So each of its answers has the warning "Neither objective nor search_queries were provided, provide at least one to increase the relevance of excerpts."
- An extraction answer has `extract_id`, `results`, `errors`, `warnings`, `usage`, `metadata` and `session_id`. A page has `url`, `title`, `excerpts`, `full_content`, `publish_date` and `acquired_at`. `acquired_at` is a date-time in UTC at the start of a day, for example `2026-11-29T00:00:00Z`.
- `errors` has one entry for each link that the provider could not read. An entry has `url`, `error_type`, `http_status_code` and `content`. The types seen are `http_error` with 404, `connect_error` and `fetch_error`. Such a link gives no page, and `usage` does not count it. `usage` is `[{"name":"sku_extract_excerpts","count":N}]`, where N is the number of pages of the answer. It is `[]` for an answer with no page.
- The provider parsed a document in the portable document format (PDF). A file of one line gave that line. The text has no page numbers. For an image, the provider gave a description that a model wrote, in an `<img>` element. That text is not the content of the image.
- `advanced_settings.full_content` can be an object. The value `{max_chars_per_result: 2000}` cut each page at 2,000 characters. The adapter sends `true`. Then a page had up to 187,648 characters, and an answer of 20 pages was 2.55 MB.
- The link of a page in the answer is the link of the request. The provider gave a page for a link of 2,139 characters and for a link with a user name and a password. The adapter refuses each of them in the request, before any call.
- A link that is two times in a request gives one page. Two links that differ only in `http` and `https` gave one page and no entry in `errors`. The order of the pages is not the order of the request.
- An answer with 422 has `type` and `error` with `ref_id`, `message` and `detail`, as in the OpenAPI document. `detail` is `null` or has `errors`, a list of `{type, loc, msg, input}`. `ref_id` equaled the header `x-request-id` in each of the 19 answers. [Warnings and errors](https://docs.parallel.ai/resources/warnings-and-errors)
- An answer with 401 or with 429 has only `code` and `message`. It has no `type` and no `ref_id`. A `POST` with no key gave 401 with `{"code":16,"message":"No API key provided (C.0)"}`. A `POST` with a wrong key gave 401 with `{"code":16,"message":"Invalid API key (C.1)"}`. A `GET` gave 401 with `{"code":7,"message":"Product(s) unavailable to provided credential"}`. The adapter sends only `POST`. A 429 gave `{"code": 8, "message": "Rate limit exceeded for quota: /*/search@key-quota_search_pm. Please contact support@parallel.ai for higher rate limits."}`. An answer with 404 has only `detail`.
- A 401 and a 429 have no header `x-request-id` and no header `server-timing`. Each other answer has both.
- Through the adapter, a 401 gives `authentication_failed` with `retryable` false. A 422 gives `provider_rejected`. The charge of each stays `uncertain`.
- No call gave 402, 403, 408 or a 5xx. The tests of these statuses use built answers.

The headers of a rate limit and of a quota:

- No answer of the 872 had a header that states a rate limit or a quota. The names seen are `cf-cache-status`, `cf-ray`, `connection`, `content-encoding`, `content-type`, `date`, `server`, `server-timing`, `set-cookie`, `transfer-encoding`, `via` and `x-request-id`. The documentation names no header of a rate limit. [API rate limits](https://docs.parallel.ai/getting-started/rate-limits)
- An answer with 429 has no header `retry-after`. The adapter then gives `rate_limited` without `retryAfterMs`. Such an answer came in about 650 milliseconds (ms).
- The limit is 600 POST requests to `/v1/search` in a window of 60 seconds that rolls. The first 429 was the 601st search request in such a window. Exactly 600 requests before it got 200, and each refused request did not count. The 7 requests in flight with it got 429 too. A request 2.2 seconds later got 200. The documentation states 600 requests per minute for Search and 600 for Extract.

The prices. The page of pricing stated them on 2026-11-29. No call confirmed them on the account of the project.

- Search costs $1 per 1,000 requests for `turbo` and for `fast`. It costs $5 per 1,000 requests for `basic` and for `advanced`. Each request includes 10 results. A result above the first 10 in a request costs $1 per 1,000. Extract costs $1 per 1,000 Uniform Resource Locators (URLs). [Pricing](https://docs.parallel.ai/getting-started/pricing)
- The price on the account is not readable from a worker. The usage endpoint needs a token of the Account API with the scope `usage:read`, and the caller must be an administrator of the organization. It refused the key of the Search API in each of 4 calls. So the validation cannot confirm a price on the account, the quota of the account, its spend limit, or the sum that the provider bills. [Usage Data API](https://docs.parallel.ai/integrations/usage-api)
- The member `usage` of an answer counts items and not dollars. It gives three signs on the billing. `sku_search` is 1 for each answer with 200, also for a request with 6 queries. A link that Extract could not read is not counted. A result that the request asked for and that the answer does not have is not counted. The billing of a failed call is unknown. The page of pricing states "Failed runs are not billed" for the Task API and for the Responses API only.
- The cost of the validation at these prices is $1.622 for the 840 answers with 200. The price of the 36 answers with another status is not known. The limit of the task is $6.

What the prices mean for the budgets of spec.md §12.2:

- `fast` costs $0.001 for each request with at most 10 results. The illustrative model of a Deep run holds for this mode: 60 calls at $0.001 cost $0.060.
- `advanced` costs $0.005 for each request with at most 10 results. That is five times the illustrative price. A request with 20 results costs $0.015. So 60 such requests cost $0.90, and 100 cost $1.50.
- `turbo` has the price of `fast` and the same 10 results a request. Its answers were faster. For 14 of 20 queries, its excerpts had 31% to 41% of the characters of `fast`. For the other 6 queries, it gave the same number of characters as `fast`. The cause of the difference is not known (live).
- Extraction is not in the illustrative model. The estimate of the adapter is $0.001 for each page of the answer. The reservation is $0.001 for each link of the request.
- spec.md §4.4 asks for fast search modes for most calls. The mode `deep` of the port maps to `advanced`. So a deep call costs five times a fast call before its additional results. It also took about 3.5 times longer (live). Since T036 (2026-11-30), the retrieval policy sends each search in `fast`. A search in `deep` needs the material gap that it closes.

Latency on the live API (2026-11-29). Each time is from the request to the end of the answer. p50 is the median.

- A sequential search with 20 different queries in each mode gave these times. `turbo`: p50 456 ms and at most 608 ms. `fast`: p50 595 ms and at most 742 ms. `basic`: p50 1,425 ms and at most 2,278 ms. `advanced`: p50 2,066 ms and at most 3,770 ms.
- The 14 searches of the fixed query set through the final adapter took 522 to 997 ms in `fast`. They took 757 to 2,057 ms in `advanced`.
- 32 calls of `fast` at the same time gave p50 805 ms and at most 1,577 ms.
- An extraction through the adapter took 198 to 284 ms for 3 links. It took 1,480 to 4,942 ms for 10 links of mixed kinds, and 491 to 1,528 ms for 20 links.
- One raw request with an objective and the full content took 6,646 ms. One raw request for 2 links with `fetch_policy.max_age_seconds: 600` took 3,742 ms. That policy asks for a copy of the page that is at most 600 seconds old.
- The documentation states 200 ms to 3 seconds for Search and 1 to 20 seconds for Extract. It also states that a live fetch of a page has a dynamic timeout, typically 15 to 60 seconds. The slowest search of the validation took 3,770 ms against the limit of 15 seconds. The slowest extraction took 6,646 ms against the limit of 60 seconds. So the two time limits hold for each answer of the validation, and they do not change. An extraction with a live fetch of a slow page can reach the limit of 60 seconds. The limit has no margin for that case.

The fixed query set and the form of the request:

- The set has seven queries. Four are keyword queries of 37 to 48 characters: a technical limitation, a time-sensitive release, a niche algorithm, and the technical limitation in German. Two are questions. One has 107 characters. The other has 311 code points, and that is above the limit of the service. One query has nonsense words. The file `fixed_queries.json` in the evidence of T021 has the seven queries with an objective and three keyword queries for each.
- Each query ran in `fast` and in `advanced` through the final adapter. The 14 answers each have 10 results. The files `search-success.json` and `search-deep.json` hold the two answers of the first query. The files `fixed-q2-fast.json` to `fixed-q7-deep.json` hold the other 12 answers. Three more calls asked for 20 results in each mode and for 5 results in `fast`.
- The adapter of the run `fixed` sent the whole query of 311 code points. The service used its first 200 code points and stated the warning of the cut. The file `search-truncated.json` holds that answer. The final adapter sends the first 200 code points itself. Its two answers to that query are `fixed-q5-fast.json` and `fixed-q5-deep.json`, and they have no warning.
- A request for 20 results gave 20 results in `fast` and 19 in `advanced`. The file `search-max-results.json` holds the answer with 20 results. A request for 5 results gave 5 results.
- The forms of the request in the comparison are `a`, `b` and `c`. `a` is the request of the adapter, with one query. `b` adds a goal-style `objective`. `c` has an `objective` and three keyword queries. Each answer has 10 results, so two answers have 70 links in all.

| The two answers | Links in common, `fast` | Links in common, `advanced` |
| --- | --- | --- |
| The same request `a`, seconds apart | 66 of 70 (94%) | 63 of 70 (90%) |
| `a` and `b` | 37 of 70 (53%) | 37 of 70 (53%) |
| `a` and `c` | 31 of 70 (44%) | 35 of 70 (50%) |
| `b` and `c` | 42 of 70 (60%) | 43 of 70 (61%) |
| `a` in `fast` and `a` in `advanced` | 33 of 70 (47%) | the same comparison |

- The mode changes more links than the form of the request does. `fast` and `advanced` share 47% of their links for the same request.
- The documented best practice is `c`: a goal-style `objective` and 1 to 3 short keyword queries. It shares 44% to 50% of its links with the request of the adapter. So the two forms lead to different pages, and neither form is known to be better.
- The mean number of distinct hosts in an answer of 10 results was 8.3 for `a` in `fast`, 7.1 for `b` and 7.4 for `c`. It was 6.5 for `a` in `advanced`, 6.4 for `b` and 6.1 for `c`.
- A request for 20 results held the first 10 results of the answer to the same request in 62 of 70 cases (89%). A request for 5 results held the first 5 results in 28 of 35 cases (80%).
- The sample has no label of relevance. So it cannot show which form gives results of a better quality.
- For the question of 311 code points, the forms with the whole question as `objective` gave the same 10 links. The cut query alone shared 5 of its 10 links with them.

Differences from the assumptions of spec.md §4.4 and from the table of spec.md §12.2. Each item was verified on 2026-11-29.

1. spec.md §12.2 states $0.001 for each of 60 calls of Parallel. That price is for `turbo` and for `fast` only. `basic` and `advanced` cost $0.005 for a request (documentation). Each result above 10 in a request costs $0.001, and each page of an extraction costs $0.001.
2. spec.md §4.4 asks to verify the quota headers. The live API sends no header of a rate limit and no header of a quota. So there is no such header to read. A 429 has no `retry-after`. The limit is 600 requests in a window of 60 seconds that rolls. A scheduler must count the calls itself, and the adapter gives `rate_limited` without `retryAfterMs`.
3. spec.md §4.4 asks to prefer the fast modes and to use a deeper mode only for a gap. The mode `advanced` costs five times `fast` and takes about 3.5 times longer. The provider also has the mode `turbo`. It has the price of `fast` and it was the fastest mode. For 14 of 20 queries, its excerpts had about a third of the characters of `fast`. For the other 6 queries, it gave the same number of characters (live). The documentation states that it supports queries in English and in Japanese only. One query in German gave 10 results (live).
4. The documentation recommends a goal-style `objective` and 1 to 3 short keyword queries. `SearchRequest` has one query and no objective, and the adapter sends that one query. The request of the adapter shares only 44% to 53% of its links with the two forms that have an `objective`. The quality of the results of the forms is not measured.
5. The service uses only the first 200 code points of a query. A longer question loses its end. The adapter now sends at most 200 code points and no longer refuses a long query.
6. spec.md §4.4 asks to preserve the publication date. The provider states a day and no time, and 905 of 3,077 pages (29%) had `null`. The adapter gives the first instant of the day in UTC.
7. spec.md §4.4 asks to use a dedicated parser for a document in PDF and to preserve page numbers. The provider parses the document itself. Its text has no page numbers, and the adapter does not know the type of the file.
8. spec.md §4.4 asks to keep optical character recognition out of the default path. For an image, the provider adds a description that a model wrote to the content, in one element `<img>...</img>` (live, 2026-11-29). The page of a link that ends in `.png` in `tests/fixtures/parallel/extract-success.json` has 664 code points of that form in `full_content`, and its one excerpt is the same text. No other page of a recorded answer has that markup. Until 2026-12-03, the adapter made a snapshot `full_content` with that description. Since 2026-12-03 (T036), the adapter removes that element from the content of each page. A page whose full content is only a description of an image gives no snapshot, and `extractWithStatus` states `no_text` for its link. A scanned document was not tested. The adapter cleans the answers of an extraction only. Whether an answer of a search carries the markup in an excerpt is not known, because no recorded answer of a search has it. A description that is longer than the bound of the content of a page loses its end tag when the provider cuts the page. The part that stays is then the content of a snapshot `full_content`. The recorded description has 664 code points, and the documented bound is 50,000.
9. spec.md §4.4 asks for a typed status when a file is scanned, oversized or unreadable. The provider puts a link that it could not read in `errors`, with an `error_type` and an HTTP status. Until T036, the port had no typed status for an extraction. The adapter dropped that member, and the caller had to compare its links with the snapshots. Since T036 (2026-11-30), `SearchProvider.extractWithStatus` gives each link that gave no snapshot with one of four statuses (see "Exa search adapter and retrieval policy"). A recorded answer proves it. A scanned document was not tested, and a file that the provider refuses for its size was not tested. One recorded answer has the link of a large file in the PDF format for which the provider states `http_error` with the status 404. The adapter gives that link the status `provider_error`. The answer does not state the cause of the error.
10. spec.md §4.4 asks to store bounded content. Until T036, the request of the adapter had no limit on the full content of a page. One page had 187,648 characters, and one answer was 2.55 MB (live). The provider has `max_chars_per_result` for that. Since T036 (2026-11-30), the request states that bound with `limits.pageContentChars`, and its documented value is 50,000 code points. The live API cut three pages at exactly 2,000 code points on 2026-11-29, when a raw request stated that value (T021). The documented value was not sent to the live API.
11. spec.md §4.4 asks to respect robots and access controls. With provider-managed extraction, the provider does the fetch. The validation did not test how the provider treats a source that refuses a robot or asks for authentication.
12. An error answer is not always the object of the OpenAPI document. A 401 and a 429 have only `code` and `message`, and a 404 has only `detail`. A 401 and a 429 have no header `x-request-id`.
13. `usage` counts items and not dollars. Its names are `sku_search`, `sku_additional_search_results` and `sku_extract_excerpts`. The answer states no charge, so the charge of each call stays an estimate.
14. The answer has the member `metadata`, which the OpenAPI document does not name. It was `null` in each answer.
15. The service accepts more than the documentation states in two cases. An extraction accepted 22 links, where the documentation states 20. A search accepted 6 entries of `search_queries` and used the first 5. The adapter keeps its limit of 20 links and its one query.
16. The request of an extraction has no `objective` and no `search_queries`. So each answer of the adapter has one warning. The provider recommends at least one of the two for a better relevance of the excerpts.
17. spec.md §4.4 asks for a bounded retry when a provider is throttled. A retry 2.2 seconds after a 429 got 200 (live). The window of 60 seconds had begun to free. No header states how long a new attempt must wait.

Links that the contract refuses, and the decision:

- The rule is `SourceUrlSchema` in `src/service/validation/primitives.ts`. It refuses four kinds of link. `too_big`: a link above 2,048 code points (`CONTRACT_LIMITS.urlChars`). `unsafe_uri_scheme`: a scheme that is not `http` or `https`. `invalid_url`: a link that is not absolute, or that has a hidden character. `url_with_credentials`: a link with a user name or a password.
- Count on 2026-11-29, for the recorded answers of the fixed query set. The sample has 100 answers with a successful answer and 1,114 results. 253 links are distinct. `SourceUrlSchema` refuses 0 of the 1,114 links. No rule refused a link. A second rule in Python also refuses 0. The longest link has 210 code points, the median is 68 and the 99th percentile is 152, against the limit of 2,048. 26 links have `http` and 1,088 have `https`.
- Count for all the searches of the validation. The sample has 810 answers and 3,077 results, with 692 distinct links on 335 hosts. `SourceUrlSchema` refuses 0 of the 3,077 links.
- The 16 recorded search answers in `tests/fixtures/parallel` have 170 results. `SourceUrlSchema` refuses 0.
- The only refused links are two that a raw probe of the extraction sent on purpose. One has 2,139 code points, and the rule is `too_big`. One has a user name and a password, and the rule is `url_with_credentials`. The provider gave a page for each. The adapter refuses each of them in the request, before any call.
- The cause of the finding is a call at `f40d8fd` on 2026-11-29 before this validation. One link of 2,135 characters in an answer of a search made `searchResultsOf` fail the whole call with `invalid_response`. The charge stayed `uncertain`.
- The decision is to remove only the result with the refused link, or only the page of an extraction. The other results of the answer stay.
- The reason has six parts. No link of a search answer was refused in 3,077 results. The provider bills the request, because `sku_search` is 1 in each answer with 200. So a failure of the whole call would lose an answer that the run paid for. The provider gives the same links again for the same query: 94% in `fast` and 90% in `advanced` for two requests seconds apart. So a new attempt would fail in the same way. The other results pass the same checks. spec.md §4.5 step 1 asks to normalize the results. The worker in `src/worker/jobs.ts` already skips a link that the contract refuses.
- The change is in `searchResultsOf` and in `snapshotsOf`, which use `isSourceUrl`. The tests "a result with a link that the contract refuses gives no result, and the other results stay" and "a page with a link that the contract refuses gives no snapshot, and the other pages stay" are in `tests/providers.parallel.test.ts`.

Parts that remain unverified. Each item needs the account of the provider, or a call that the validation did not make.

- The price of each mode on the account of the project, the quota of the account and its spend limit. The usage endpoint needs a token of the Account API with the scope `usage:read`, and an administrator of the organization must make it.
- Whether the provider bills a call that failed. The validation has 36 answers without 200: 4 with 401, 1 with 404, 19 with 422 and 8 with 429. A 5xx, a timeout and a call that ends at the limit of the adapter were not seen.
- The body of an answer with 402, 403, 408, 500, 502 or 503. The tests of these statuses use built answers.
- An answer with no result, and a page with no excerpt. Neither came in 810 answers. The tests of these cases use built answers.
- The quality of the results of the request with one query against the documented form. The sample has no label of relevance.
- The mode `turbo` with a language other than English and Japanese. One query in German gave 10 results. The endpoint `https://eu.parallel.ai` was not called.
- An oversized file in an extraction, and a page for which the provider can give no text.
- A scanned document in an extraction. The validation sent one image, and the provider gave a description of a model for it.
- Whether the limit of Extract is also 600 in a window of 60 seconds, and whether the two endpoints share one limit. The validation sent at most 14 extractions in a minute.

Evidence:

- `tests/providers.parallel.test.ts` has 120 tests. They use a fixed clock and a client that gives recorded answers. The client of the runtime refuses each call, and a check after each test proves that no test reached it. Update of 2026-12-03 (T036): the file has 140 tests on the tree of that day, and its client gives built answers too.
- One test sends each of the 16 recorded search answers of the live API through the adapter. The adapter sends the request of the record. Each result passes `SourceSnapshotSchema`, and the estimate equals the price of the mode and of the results of the answer.
- The other files of tests of the providers pass without a change: `tests/providers.test.ts`, `tests/providers.cerebras.test.ts` and `tests/providers.jev.test.ts`.
- The 14 searches of the fixed query set through the final adapter form acceptance item 1. The run `final` has 22 calls and cost $0.097 at the prices of the page.
- The 27 recorded answers are the input of the offline tests. They form acceptance item 2. A script compared each file with the record of its call, and each file equals its record.
- The evidence of T021 is under `evidence/` of its artifact directory. It has the 10 runs with each request and answer, the plans, the scripts, the analyses, the copies of 11 pages of the documentation and the log of each test. The key of the API is in no record.
- `bun run typecheck` passes. The mutation check changed one rule at a time in 212 places of the three modules of the adapter and in 8 values of 6 recorded answers. 209 of the 220 mutants made at least one test fail. The other 11 did not, and each has a reason from the inputs of its value.
- `bun run verify` passes on the tree of the result merged with the tip of the run: 1,835 tests and 0 fail. The research notes have the commands and the evidence.

Work for later tasks:

- T050: read the delay of a 429 from `ProviderError.retryAfterMs`, because the record of the attempt has no member for it. The live API of Parallel sends no `retry-after`, so `retryAfterMs` is absent. A scheduler must then choose its own delay. The limit of Parallel is 600 searches in a window of 60 seconds that rolls, and no header states the use of the window.
- T049: the charge of each call of Parallel is an estimate, and it is uncertain after a failure. `lastHeaders()` gives empty records for Parallel, because its live API states no rate limit and no quota. The usage endpoint of Parallel gives the billed usage of a day, but it needs a token of the Account API with the scope `usage:read`.
- The task that owns the retrieval policy: a query loses its end above 200 code points. The coordinator must send keywords or a short question, and not a long question. The documented form of the request needs an objective and more queries, and that is a change of the port.

Open questions:

- `SearchRequest` has one query and no objective. The live API accepts it, and the documented form shares about half of its links with it. The quality of the two forms is not measured. A change of the port is the work of the task that owns it.
- The provider states `acquired_at` for a page of an extraction. The adapter does not read it, and the time of retrieval is the clock of the adapter. `acquired_at` was the start of a day in UTC, in 14 distinct values from 2026-08-20 to 2026-11-29. So it is the day of the cache of the provider and not the time of the call.
- Will the provider send a header of a rate limit later? The configuration can name it, and `lastHeaders()` will give its value.
- The scheduler reads the delay from the error in the process of the call. A scheduler that reads the record of the attempt after a restart finds no delay.

### Qwen research model adapter

Built on 2026-11-29 (task T018). `src/providers/generation` has the `ResearchModel` of spec.md §9 on a model of constrained JSON generation. `src/providers/cerebras` has the hosted adapter for `qwen-3.8-27b` of Cerebras (spec.md §3, §5.1). The same interface admits a self-hosted generation adapter. Such an adapter needs only a provider name and `complete(request, context)`. A fake Hypertext Transfer Protocol (HTTP) server on the loopback interface answers each test, and no test reaches a network. The live smoke of T018 made one call of each operation to the deployed model, and one more call of extraction. The [research notes on the Qwen adapter](/notes/2026-11-29-t018-qwen-research-model-adapter.md) have the sources, the commands and the open questions. A repair of 2026-12-01 added the assumptions of a plan to the answer of the model. The part "The assumptions of a plan" below has its result.

Layout:

- `src/providers/generation/roles.ts` has `RESEARCH_ROLE_LIMITS`, the table of limits of spec.md §5.1. Each role states its efforts, its limit of completion tokens and the operation of the attempt ledger.
- `src/providers/generation/schemas.ts` has the contracts of the three answers and `jsonSchemaOf`.
- `src/providers/generation/prompts.ts` has the system message and the user message of each operation.
- `src/providers/generation/answers.ts` checks the JSON of each answer. It makes the plan, the claims and the result of an analysis.
- `src/providers/generation/index.ts` has `GenerationModel`, `readAnswer`, `repairRequestOf` and `createResearchModel`. `createResearchModel(generation)` gives `plan`, `extract` and `analyze` on any `GenerationModel`.
- `src/providers/cerebras/contract.ts` has the configuration, `MEASURED_CEREBRAS_CONFIGURATION` and the body of a request. It also has the estimate of the prompt tokens, the reservation and the rules of a strict schema.
- `src/providers/cerebras/http.ts` reads an answer that is JSON and an answer that is a stream of server-sent events.
- `src/providers/cerebras/index.ts` has `createCerebrasResearchModel(options)`. The options are `apiKey`, and the optional `configuration`, `ledger`, `now` and `fetch`.
- `src/providers/requests.ts` accepts an optional member `passages` on `ExtractionInput`. A passage has the identifier of its source and its text.
- `tests/fixtures/cerebras` has 11 answers: 2 that T004 recorded, 3 that are scripted, 4 that the live smoke of 2026-11-29 recorded and 2 that the live validation of 2026-12-01 recorded. `tests/providers.cerebras.test.ts` has 115 tests.

Decisions:

- The roles `planning`, `extraction` and `branch_analysis` serve `plan`, `extract` and `analyze`. The four other roles of the table are for a caller of `complete`, for example a caller of reasoning.
- Each call sends `reasoning_effort` and `max_completion_tokens` with the values of its row of the table. An omitted field makes the model reason at the effort `high`, and an omitted limit reserves 16,384 tokens (T004).
- Two roles have two efforts in the table. The configuration states the effort that a call sends: `none` for the extraction and `low` for the gap analysis, as T004 measured. The other roles have one effort, which is not configuration.
- The adapter sends the request itself with the client of the runtime. It needs no package of the provider. The request states `model`, `messages`, `reasoning_effort`, `max_completion_tokens`, `temperature`, and `stream` with `stream_options.include_usage`. It states `response_format` with `type: json_schema`, `strict: true`, the `name` of the schema and the schema.
- The request states none of `enable_thinking`, `thinking_budget`, `preserve_thinking`, `disable_reasoning` and `reasoning_format`. T004 measured that the first three give HTTP 400, and that `reasoning_format: "raw"` moves the reasoning into the content.
- Before a call, the adapter checks the name of the schema and the schema against the rules that T004 measured. The root is an object with properties. Each object has `additionalProperties: false`. Each array has one schema for its items. The adapter refuses 14 keywords, each `$ref`, and a nesting depth above 10. A defect gives `adapter_error` with `sent: false` before the call, so the ledger has no attempt and no uncertain charge for it.
- The depth rule counts a schema that has schemas below it: an object, an array or a union. The root is the level 1. T004 accepted 10 such levels and refused 12. The adapter refuses 11 and more.
- The conversion of zod 4.6.7 can state only `$ref` and `const` of the 14 keywords. The other 12 entries are rules that T004 measured, and a test states each one as JSON.
- The measured configuration asks for a stream. A chunk states its text in `delta.content`. The schema of a message and of `delta` names `content` only, so the adapter drops each other member before it reads a chunk. The finish reason is that of the last chunk that states one. The usage is that of the last chunk that states one.
- The provider states the usage in the chunk that states the finish reason. The reasoning tokens are a part of the completion tokens, and `completion_tokens_details.reasoning_tokens` states their count.
- An answer is complete only when the finish reason is `stop`. The finish reason `length` means that the answer stopped at the limit of the tokens. Each other finish reason, and a missing one, means that the answer ended before it was complete.
- An incomplete answer gives `invalid_response` with the detail `answer.finish_reason`. Text that is not JSON gives `invalid_response` with the detail `answer.content`. Each error keeps the usage and the estimated charge of the answer, because the provider charged for its tokens.
- The adapter makes at most one repair. The repair is a second HTTP request and a second attempt in the ledger. It has the role, the limit and the schema of the first request. It repeats the messages of the first request. It adds the JSON of the refused answer as an assistant message, and then one user message. That message states the defect and the change, and it asks for JSON only.
- An answer that is incomplete or that is not JSON is of no use to the model, so a repair does not show it. The reasoning of the model is in no message, result, error or record of the adapter.
- A plan needs at least one required question and at least one branch. A branch needs at least one query, and it must serve at least one required question by a number of the answer. Each query must be a valid search request by the rule of the port, so a query above 4,000 characters is a defect. The model states no identifier of a required question or of a branch. The adapter gives `rq-1`, `branch-1` and so on. An assumption is the one item whose identifier the model states.
- One repair states at most four defects. The error has the member of the first defect, and it states each defect and each change.
- The prompt asks for 1 to 6 required questions, for 1 to 5 branches and for 1 to 4 queries in a branch. The schema has no bound on these counts, and the adapter does not bound them. The limit of the completion tokens bounds the answer, and the scheduler caps the plan.
- The input of `extract` states the text of each passage. The prompt puts each passage under the number of its source, and it asks for a copy of the passage as the quote. The adapter leaves out a claim in three cases. Its text or its quote is above a bound of the evidence ledger, which is 1,000 characters. Its number names no source. Its quote does not occur in a passage of its source.
- A claim that the adapter leaves out causes no repair, and the other claims stay. A claim with a member of another type causes one repair. The prompt asks for at most 10 claims, and the schema has no bound on the count. An input without passages causes no check of the quotes. The evidence ledger makes that check when a claim enters it.
- The prompt asks for at most 5 follow-up queries, and each one must be a valid search request. The notes have at most 1,000 characters. The adapter gives the notes and the queries to its caller, and it records the usage. It keeps no reasoning (spec.md §5.1).
- Each call goes through `createProviderCaller`. The caller ends the call at the earlier one of two limits: the deadline of the stage, and the limit of the configuration. The limit of the configuration is 30 seconds. Each HTTP request is one attempt in the ledger. The adapter does not retry, and it does not wait.
- Each HTTP status gives the code of the mapping that T019 made. A 429 gives `rate_limited`. A 401 and a 403 give `authentication_failed`. A 408 gives `timeout`. A 5xx and a failed connection give `provider_unavailable`. Each other 4xx gives `provider_rejected`. Each other status gives `invalid_response`. The adapter imports `httpFailureCode` and `retryAfterMsOf` from `src/providers/parallel/http.ts`, so the two adapters agree.
- The adapter states the header `retry-after` of an answer that is not a success as the member `retryAfterMs` of the `ProviderError`. So a later task reads the delay of a 429 from the error. A number of seconds and an HTTP date are valid. The adapter reads its clock only for that date.
- An answer of success whose body cannot be read gives `provider_unavailable`. An answer that is not a success and whose body cannot be read gives the code of its status. A call that was sent and failed keeps its reservation in the ledger as an `uncertain` charge.
- A malformed key or configuration gives `adapter_error` with the operation `configure` and `sent: false`. The key must have 1 to 4,096 visible characters of American Standard Code for Information Interchange (ASCII). The adapter sends it in the header `authorization` and states it nowhere else. A message of an error replaces the key by `[redacted]`.
- The provider states no charge in an answer. The adapter computes an estimate from the tokens and the price list. A reservation covers the estimate of the prompt and the limit of the completion tokens.
- The estimate of the prompt counts 128 tokens for the template of the chat and 8 for each message. It also counts the JSON of the schema and the text of each message. Three ASCII characters give one token, and a character of another script gives two tokens.

The assumptions of a plan (repair of 2026-12-01, task T018). A plan states each assumption that it makes about an ambiguous question as typed data (spec.md §2.1, §4.2), and the clients get a card for each one. The seventh review block of T018 asked the hosted model for it. The [research note of the repair](/notes/2026-12-01-t018-plan-assumptions-repair.md) has the sources, the commands and the open questions.

- `PlanAnswerSchema` has an optional member `assumptions`. It is a list of objects with `id` and `text`. The `id` has at most 128 code points, and the `text` has at most 4,000. These are the bounds that the evidence ledger accepts for an assumption. The strict schema of the request states the member as an array that is not in `required`, and the deployed model accepted it.
- The prompt of `plan` asks for "assumptions" when the question has more than one common meaning, or when it leaves open a choice that changes the answer. It asks for one assumption for each assumption about what the question means, as a time, a place, a unit or a meaning. Each has an "id" and a "text" of one sentence. It says that a question with one meaning needs no "assumptions". The schema and the prompt state no bound on the count.
- An answer with no member `assumptions`, or with an empty list, gives a plan with no member for the assumptions. So the coordinator and the clients see one form for a plan with no assumption.
- Two assumptions with one identifier are a defect with one repair. The evidence ledger refuses the whole plan for that (`invalid_plan`), and the run then uses the deterministic plan. The adapter states the defect with the path `answer.assumptions[i].id` before the plan leaves.
- The lane of Codex wrote a patch of reference for the same block at the same time. It was read and not applied. It keeps an empty list as the model stated it, and it adds no rule for two assumptions with one identifier. The worker kept its own forms, because the tests and the live validation support them.

The live validation of 2026-12-01 made 8 calls of `plan` to the deployed model `qwen-3.8-27b`, with the `system_fingerprint` `fp_ff5ec369fa997e38c79b`, `reasoning_effort` low, `max_completion_tokens` 2,048, temperature 0.2 and a stream. Each answer had HTTP 200 and the finish reason `stop`, with one request for each call and no repair. The 8 requests cost 15,494 micro-USD in estimate, which is $0.0155. The provider states no charge.

- The model stated assumptions in each of the 4 calls on an ambiguous question: 3, 3, 1 and 2. Each assumption had an identifier and one sentence.
- The model also stated 2 assumptions in each of the 2 calls on a question with one meaning that leaves a choice open: the platform, the region, or the meaning of a term.
- The model stated no member `assumptions` in the 2 calls on a question with one meaning and no open choice.
- In 2 calls, one assumption stated the time as "current (2024–2025)". The prompt of `plan` states no time of reference, so the model guessed it. See the open questions.
- The estimate of the prompt stayed above the tokens that the provider reported. It was 15 to 17 percent higher in the 8 calls.
- Two fixtures record these answers: `live-plan-assumptions.json` has 3 assumptions, and `live-plan-single.json` has no member. The tests read them with no network.
- `PLAN_CAPS` in `src/research/runs/queries.ts` caps no count of assumptions. In `consolidate`, each assumption takes one card from the limit of the cards of the claims, with one card at the least. T023 has the followup (`research-model-bounds-no-count`). Update of 2026-12-01 (T023): `PLAN_CAPS.assumptions` is 3. The coordinator keeps the assumptions that the store can keep, in their order, and it cuts the count to 3.

Evidence of the repair:

- `tests/providers.cerebras.test.ts` has 115 tests and 1,238 calls of `expect()`. On the base `c16de3a` without the change of the 3 source files, 9 of its tests fail.
- A mutation check changed one rule at a time in 19 places of the 3 files that the repair changed. Each change made at least one test fail. The run took 5.6 seconds with 2 runners.
- `bun run typecheck` passes. The other test files that load the module need no change: `tests/providers.test.ts` passes its 256 tests, `tests/providers.parallel.test.ts` its 136, `tests/providers.jev.test.ts` its 128 and `tests/writers.test.ts` its 102.
- `bun run verify` passed on the tree of this result, which is also the tree merged with the tip `c16de3a`. It ran 2,393 tests in 173 seconds with Docker Compose.

The live smoke of 2026-11-29, from 02:31 to 02:32 Coordinated Universal Time (UTC). The worker sent the requests of this adapter to the deployed model `qwen-3.8-27b`, with the `system_fingerprint` `fp_ff5ec369fa997e38c79b`. Each request had temperature 0.2 and a stream. Each answer had HTTP 200 and the finish reason `stop`, and no call needed a repair. The four requests cost 5,561 micro-USD in estimate, which is $0.0056. The passage is public documentation text that the workloads of T004 use (`eval/spikes/lib/workloads.ts`). The question, the objective and the context are about that passage.

| Call | `reasoning_effort` | `max_completion_tokens` | Name of the schema | Prompt tokens, estimate / reported | Completion tokens (reasoning) | Time to the headers / to the end of the call |
| --- | --- | --- | --- | --- | --- | --- |
| `plan` | low | 2,048 | `research_plan` | 694 / 608 | 989 (497) | 364 / 911 ms |
| `extract`, first form of the prompt | none | 1,536 | `evidence_extraction` | 829 / 711 | 382 (0) | 281 / 467 ms |
| `analyze` | low | 2,048 | `branch_analysis` | 543 / 469 | 384 (248) | 341 / 535 ms |
| `extract`, final form of the prompt | none | 1,536 | `evidence_extraction` | 928 / 786 | 264 (0) | 441 / 556 ms |

- The deployed model accepted these settings. `response_format` had `type: json_schema` and `strict: true` in a stream. Each request had the effort and the limit of its row. The model accepted the three schemas. Each has a root object with `additionalProperties: false`. They state arrays of objects and of text, a number with `minimum` and `maximum`, and an integer with `minimum` and `maximum`.
- A script compared the body that the adapter builds with the body of each recorded request. The bodies are equal for the plan, for the analysis and for the second extraction. The first extraction answered an earlier form of the prompt.
- The effort `none` gave no reasoning event and 0 reasoning tokens. The effort `low` gave 54 reasoning events for the plan and 25 for the analysis. The transport of the smoke removed each one before the adapter read the stream.
- The estimate of the prompt stayed above the tokens that the provider reported. It was 14 to 18 percent higher in the four calls.
- The first extraction gave 5 claims. Two quotes had "..." in the place of words of the passage, so the adapter left out their claims and kept 3. The prompt then got a rule with an example of that defect. The second extraction gave 4 claims, and each quote was a continuous span of the passage. Each result is one sample.
- The headers of each answer state the limits of the account: 450 requests per minute, 27,000 per hour and 648,000 per day. They state 150,000 tokens per minute, 9,000,000 per hour and 216,000,000 per day.
- The call of the plan took 911 ms. T004 measured 587 ms at the median (p50) and 708 ms at the 95th percentile (p95) for the planning. That prompt had 322 tokens, and this prompt had 608 tokens. One call is not a measurement.

The latency of the nine role groups of T004 is the reference for a call of this adapter. Each group had 12 requests on 4 streams, and each gave 12 valid answers of 12. The time to the end of the answer was 350 to 809 ms at p50 and 564 to 2,966 ms at p95. The three columns are p50, p95 and the maximum.

| Task of spec.md §5.1 | Effort | Limit of completion tokens | Time to the end of the answer, ms |
| --- | --- | --- | --- |
| Query expansion | none | 512 | 350 / 564 / 570 |
| Research planning | low | 2,048 | 587 / 708 / 712 |
| Evidence extraction | none | 1,536 | 441 / 587 / 666 |
| Evidence extraction | low | 1,536 | 637 / 713 / 724 |
| Branch analysis | low | 2,048 | 619 / 717 / 748 |
| Gap analysis | low | 2,048 | 676 / 906 / 983 |
| Gap analysis | medium | 2,048 | 781 / 943 / 973 |
| Contradiction resolution | medium | 4,096 | 622 / 883 / 992 |
| Exceptional hard reasoning | high | 8,192 | 809 / 2,966 / 3,584 |

Parts that remain unverified. Each item needs more calls to the live application programming interface (API).

- The repair on the live API. No live call needed a repair, so the deployed model has not read the text of a repair.
- A truncated answer, a 429, a 5xx, a 401 and a cut stream on the live API, in answer to a request of this adapter. T004 recorded the 429 and the 400 of the fixtures, in answer to other requests. The truncated answer, the 503 and the stream are scripted.
- The latency with the prompts of this adapter: one sample for each operation.
- The effort `low` for the extraction and the effort `medium` for the gap analysis. The smoke used `none` and `low`.
- An answer that is not a stream. The measured configuration asks for a stream, and the reader of an answer that is JSON has scripted answers only.
- The share of claims that a passage does not support, and the share of answers that need a repair. One extraction gave 2 quotes with "..." in 5.

Evidence:

- At the result of 2026-11-29, `tests/providers.cerebras.test.ts` had 109 tests and 1,115 calls of `expect()`. The repair of 2026-12-01 states the counts of today above. A fake HTTP server on the loopback interface answers each request. In a test, the client of the runtime accepts only a call to the loopback interface. A check after each test proves that no test tried another host.
- Acceptance item 1: each request has `response_format` with `strict: true`. A truncated answer gets one repair. A second truncated answer ends the call, with no third request. Text that is not JSON gets one repair without an assistant message. An answer of another form gets one repair that shows the model its JSON.
- Acceptance item 2: one test reads the table of limits of the adapter and compares it with spec.md §5.1, role by role.
- Acceptance item 3: a request states `reasoning_effort` and none of the fields that T004 refused. One test gives a stream that carries reasoning to the adapter, and it proves that the reasoning is in no result, error, message or record.
- Acceptance item 4: the fake server answers a success, a truncated answer, a 429, a 400 and a 5xx. A raw TCP server cuts the body of one answer.
- At the result of 2026-11-29, `tests/providers.test.ts` needed no change and passed its 256 tests. `tests/providers.parallel.test.ts` needed no change and passed its 108 tests. The three files passed 473 tests together.
- A mutation check changed one rule at a time in 358 places of 10 files of `src/providers`. It changed 18 values of 9 files under `tests/fixtures/cerebras`. 372 of the 376 changes made at least one test fail. Two changes removed an export of the barrel, so the test file did not load. Two changes made no test fail, and each has a reason from the inputs of its value:
  - `h19`: two lines of data of one event of a stream are joined without the newline between them. The data is JSON, and a newline between two lines of data is whitespace for the parser of JSON.
  - `i48`: the condition of the repair checks that the error is a `ProviderError`. The member `refused` is set on the line before the only `throw` of that block, and that `throw` makes a `ProviderError`.
- `bun run typecheck` passes. `bun run verify` passed on the tree of this result merged with the tip `4dab4aa` of the run. It ran 1,326 tests in 68 seconds with Docker Compose, and in 55 seconds with a private cluster.

Work for later tasks:

- T022: make the research model of Cerebras in `startWorker` for the live mode. Call `createCerebrasResearchModel({ apiKey, ledger, now })`. Read the key from the environment: `.env.example` names `CEREBRAS_API_KEY` and `RESEARCH_PROVIDER=cerebras`. Give the adapter the ledger and the clock of the process. Without a key, the construction throws the `adapter_error` of `configure`.
- T023: the adapter bounds the form and the rule of each item, and it bounds no count. A plan can have more branches, and an analysis can have more follow-up queries, than the prompt asks for. The coordinator must cap them against the limits of the run (spec.md §4.6).
- T024: the writer needs a call for text that is not JSON. `complete` always asks for JSON that agrees with a schema, and `readAnswer` refuses text that is not JSON. The table of limits has no row for the writer (spec.md §5.3).
- T050: read the delay of a 429 from `ProviderError.retryAfterMs`. The adapter does not retry, so the policy of the retry wraps the adapter. The adapter ends each HTTP request after 30 seconds at the most, and a call with a repair can last 60 seconds.
- T049: the adapter keeps no header of a rate limit. The charge of each call is an estimate, and it is `uncertain` after a failure. Add access to the headers of the last answer, as the Parallel adapter has with `lastHeaders()`.
- T066: `createResearchModel(generation)` gives `plan`, `extract` and `analyze` on any `GenerationModel`. An adapter for a self-hosted model needs only `provider` and `complete`. It can reuse the prompts, the schemas and the checks of this module.

Open questions:

- The API accepted a reference to a definition of `$defs` and refused a recursive and an external reference (T004). The adapter refuses each `$ref`, because it does not resolve references. A contract with `$defs` needs a change of the rule.
- The adapter refuses a depth of 11 and counts a union as a level. T004 measured only 10 and 12, and its probe has no union at the limit.
- The estimate of the prompt is a heuristic. It was 14 to 18 percent above the reported tokens in 4 calls, and in 4 calls only.
- A 429 states `retry-after` with 59 or 60 seconds (T004). A call that waits for that long can exceed the deadline of its stage. The scheduler decides (spec.md §7.2).
- The account reserves the estimate of the prompt plus the limit of the completion, and 16,384 tokens at the most for the limit (T004). A call of the hard reasoning reserves 8,192 tokens and its prompt. The limit of 150,000 tokens a minute admits at most 18 such calls at once, and fewer with a longer prompt.
- The header `x-ratelimit-remaining-tokens-hour` stated about 45,000,000 in each of the four answers. The header `x-ratelimit-limit-tokens-hour` states 9,000,000. One of the two headers has another meaning, so do not compute the use of the hour from the two.

### Report writers

Built on 2026-11-29 (task T024). `src/providers/writing` has the report writers of spec.md §5.3: the `default` writer on the research model of the run, and the optional `sota` writer on the frontier model of the deployment. The writer receives the frozen dossier as a context with a citation index, and it streams one Markdown report with citations in the form `[S1]`. A fake model that writes text answers each test. The adapter of Cerebras talks to a fake server on the loopback interface, and no test reaches another host. The live smoke used a synthetic dossier. The [research note](/notes/2026-11-29-t024-report-writers.md) has the sources, the commands and the evidence. Two notes of 2026-11-30 complete it. The first is [the repair of a lone surrogate in a chunk](/notes/2026-11-30-t024-writer-surrogate-repair.md). The second is [a character that the stream does not complete](/notes/2026-11-30-t024-writer-incomplete-character.md).

Layout:

- `src/providers/writing/context.ts` has `writerContextOf` and `writerContextBlocks`: the `WriterContext` and its blocks of data.
- `src/providers/writing/prompts.ts` has `WRITER_RULES`, `WRITER_SYSTEM`, `writerTask` and `writerMessages`.
- `src/providers/writing/limits.ts` has `WRITER_BUDGETS` and `desiredWords`.
- `src/providers/writing/writer.ts` has `reportChunksOf` and `createModelReportWriter`.
- `src/providers/writing/report.ts` has `writeReport`: the draft and the artifact of one call of a writer.
- `src/providers/writing/selection.ts` has `reportWritersOf` and `selectReportWriter`.
- `src/providers/index.ts` has the ports `TextModel`, `TextRequest`, `WriterDraft` and `ReportWriter`, and `caller.stream` is in `src/providers/call.ts`.
- `src/research/reports/citations.ts` has `checkUrls` and `withoutTrailingPunctuation`. `src/research/reports/fallback.ts` has `claimLinksByClaim`.
- `tests/writers.test.ts` has 102 tests in 9 blocks. Its last block keeps the chunks of a draft on a private database of PostgreSQL. `tests/reports.test.ts` has 9 tests on the addresses that a writer wrote.

Decisions:

- `TextModel` has `provider`, `model`, the optional `version` and `streamText(request, context)`. The adapter of Cerebras has `streamText` since T024. The request has no `response_format`.
- The `default` writer is `createModelReportWriter(research)`. The research model of Cerebras has the text call `streamText` since T024. The request of that call has no `response_format`. It reads `delta.content` of the stream.
- The `sota` writer is `createModelReportWriter(frontier)` on any `TextModel`. No adapter of a hosted frontier provider exists. A deployment that names a frontier writer needs that adapter.
- `reportWritersOf(policy, { research, frontier })` makes the writers of a process. `selectReportWriter(writers, run.configuration.writer)` gives the writer of the selection of a run. The process writes with no other model after a restart.
- Fast sends the effort `low` and 4,096 completion tokens. Deep sends the effort `medium` and 12,288 completion tokens. The desired output is 1,000 to 2,500 tokens for Fast and 2,500 to 6,000 tokens for Deep. The instructions ask for 750 to 1,900 words and for 1,900 to 4,500 words.
- The context of the writer has a budget of 150,000 characters, which is about 50K tokens. The contested claims are always in the context. The tables, the calculations and the unresolved items take at most one half of the budget, or as much as the contested claims took when those took more than one half. The findings take the rest of the budget in the order of the dossier. A part that the budget cut states how many items stayed out.
- The citation index of the context is a subset of the index of the dossier. `sourcesFromDossier(dossier)` gives the identifiers. A draft that cites an identifier outside the index gives `unknown_citation`.
- Each piece of the model is one `ReportChunk`, with one rule for a surrogate. The `offset` counts Unicode code points from the start of the draft that the chunks make. `reportChunksOf` is the only place that makes the chunks. A piece that ends with a high surrogate ends no chunk at that surrogate. The surrogate is the first character of the next chunk. So each chunk is well-formed Unicode text when the pieces are well-formed, and the store of PostgreSQL accepts it. PostgreSQL refuses a lone surrogate in `jsonb`. A high surrogate that no next piece completes is not in the draft. This holds in 3 cases. The first case is a normal end of the stream. The second case is an error of the stream. The third case is a next piece that starts with another code unit. The draft has one code point less for each character that no piece completed. An error of the stream reaches the caller after the last chunk. Build a lone surrogate in a test with `String.fromCharCode`: valid UTF-8 text cannot hold a lone surrogate. Repaired on 2026-11-30.
- The instructions have 11 rules. They ask for a title as a heading of level 1, for the sections `Executive summary` and `Direct answer`, and for citations in the form `[S1]`. They forbid a link, an autolink and a bare address. Each recommendation starts with "Recommendation:". The structure of the report follows the question.
- The stream goes through `caller.stream`. Each piece passes through one slot to the consumer. The attempt stays `pending` until the consumer reads the last piece. When the signal fires, the record keeps the usage that the provider stated before.
- A writer that stops after it wrote text gives a `partial` artifact. The report states that the writing was interrupted. A writer that wrote no text gives a failure without a report.
- `buildReportArtifact` refuses an address that is not the address of a captured source. The error is `unknown_url`. The citations are checked first.
- A call of a writer records the operation `synthesize` in the attempt ledger. The table `provider_attempts` of migration `0001` refuses that operation on PostgreSQL until a migration adds it.

The live smoke of 2026-11-29, from 07:59 to 08:01 UTC. The worker sent 4 requests to the deployed model `qwen-3.8-27b`, with temperature 0.2 and a stream. Each answer had HTTP 200 and the finish reason `stop`. Each call had one request. The 4 calls cost 27,275 micro-USD in estimate, which is $0.027. The dossier is synthetic, so its passages are not from the web.

| Run | Mode | `reasoning_effort` | `max_completion_tokens` | Prompt tokens, estimate / reported | Completion tokens (reasoning) | Chunks | Time to the first chunk / to the end |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Fast | low | 4,096 | 3,174 / 2,648 | 1,667 (311) | 132 | 602 / 1,268 ms |
| 1 | Deep | medium | 12,288 | 3,174 / 2,623 | 3,997 (698) | 326 | 614 / 2,247 ms |
| 2 | Fast | low | 4,096 | 3,218 / 2,674 | 2,052 (348) | 161 | 524 / 1,328 ms |
| 2 | Deep | medium | 12,288 | 3,218 / 2,649 | 3,548 (585) | 300 | 530 / 2,026 ms |

- Run 1 used the first form of the instructions, and run 2 used the final form. The Fast report of run 1 had 28 citations, with none in its executive summary and none in its direct answer. The instructions then got a rule for the two sections. The Fast report of run 2 had 44 citations, with 10 in the executive summary and 5 in the direct answer.
- Each of the 4 drafts gave a `verified` artifact. Each cites the 10 sources of the citation index. Each draft starts with two line breaks before its title, and the artifact starts with the title.
- The stream gave 201 to 203 chunks in one second, with 45.1 to 48.9 code points in a chunk.
- The estimate of the prompt stayed above the tokens that the provider reported. It was 20 to 21 percent higher in the 4 calls.

Parts that remain unverified. Each item needs more calls to the live application programming interface (API).

- A truncated draft, a 429, a 5xx and a cut stream on the live API, in answer to a request of the text call. The tests use scripted streams.
- The `sota` writer on a hosted frontier model. The tests use a fake frontier model, and no adapter of a frontier provider exists.
- The latency and the length of the report with a real dossier. The smoke used one synthetic dossier with 2,674 prompt tokens.
- The budgets of the writer. One sample exists for each mode.

Evidence:

- `tests/writers.test.ts` has 102 tests in 9 blocks. `tests/reports.test.ts`, `tests/providers.test.ts` and `tests/providers.cerebras.test.ts` pass with it. They are 537 tests and 11,692 calls of `expect()`.
- Update of 2026-12-01 (T089): on the tree of 2026-12-01, the four files have 547 tests and 11,830 calls of `expect()`. `tests/reports.test.ts` has 74 tests since the repair of T012, and `tests/providers.cerebras.test.ts` has 115 since the repair of T018.
- `bun run verify` passed on the tree of this result merged with the tip `3be909a` of the run. It ran 1,614 tests in 64 seconds with Docker Compose, and in 59 seconds with a private cluster.
- The record of the smoke is in `evidence/earlier-session/live` and `evidence/earlier-session/live-2` in the directory of the work session of the attempt of T024.

Work for later tasks:

- T023: the coordinator calls `selectReportWriter` and `writeReport`, and it publishes each chunk as a `report.delta` event. The ledger of PostgreSQL refuses the operation `synthesize` until a migration adds it.
- T027: a `report.delta` event has the number of the draft in `version`. A new number starts a new draft.
- T041: the context of the writer follows the order of the dossier. No rank exists.
- T061 and T066: the frontier writer and the local writer need an adapter that implements `TextModel`.

### Jev decision adapter

Built on 2026-11-29 (task T034). The [research note](/notes/2026-11-29-t034-jev-decision-adapter.md) has the sources, the commands and the open questions.

- `src/providers/jev` has the hosted Jev decision adapter for the endpoint `POST /v1/systemone` of TypeSafe since 2026-11-29. `src/providers/decisions` has the types of the decisions, the deterministic filters and the fallback. `tests/providers.jev.test.ts` has 128 tests.
- One request holds one state and several questions. The provider answers a batch in the time of one question: a batch of 100 questions answered in 199.9 ms on 2026-11-29.
- The alias `jev-latest` answers with the model `jev-1.14.0`. A threshold applies only when the `model` of the response is the version of the calibration.
- The thresholds are not calibrated. Each decision type has 0.7. On the 834 answers of T004, 226 judgments (27.1 percent) are uncertain at that threshold, and 67 of the 134 scores are uncertain.
- When the decision provider fails, a rule in code makes the judgment when it can. Three judgments then go to the research model: the relation of a passage to a claim, the entailment of a citation, and the correctness of a pivotal answer. The fallback skips the other judgments. A run has at most 8 calls to the research model for that.
- The records of the fallback are in the memory of a worker process. The attempts of the research model are in the ledger of providers.
- The rule that finds a contradiction knows two forms only: a clause that denies the claim, and a clause with the same subject words where each statement states a number that the other lacks. Its result is a candidate for a verification, and not a verdict.
- The estimate of the tokens of a request stays above each measured count: a fixed part of 256 tokens, one token for 3 ASCII characters that are not digits, and 2 tokens for a digit or for a character of another script.

### Exa search adapter and retrieval policy

Built on 2026-11-29 and on 2026-11-30 (task T036). `src/providers/exa` has the complementary search adapter of spec.md §4.4 for Exa. `src/providers/retrieval` has the retrieval policy of spec.md §4.4. The policy selects the search provider of a query, it bounds the new attempts after a failure, and it removes the repetitions after retrieval. The worker makes the policy in `makeProviders`, and its branch job calls `retrieve`. The same result closes two findings on the adapter of Parallel. A link that an extraction could not read has a typed status. The request of an extraction bounds the content of each page. The third finding (the form of the request and its fast mode) is a decision: the request to Parallel keeps one query and no `objective`, and each search of a branch is in the mode `fast`. No test reaches a network. No call went to the API of Exa, because the environment had no `EXA_API_KEY`. T037 provides the key, and T038 validates the contract on the live API. The [research notes on Exa and on the retrieval policy](/notes/2026-11-30-t036-exa-and-retrieval-policy.md) have the sources, the commands and the open questions.

The review of T036 found five defects in that result. The repair of 2026-12-03 closes them. After a failure of the first provider with `authentication_failed`, `provider_rejected` or `invalid_response`, the policy sends the query to the other provider one time. The adapters of Parallel and of Exa state the number of results that they refuse. The worker stops with the name of the variable when a key is malformed. A page of an image in an extraction gives no snapshot `full_content`. A title that the store cannot keep no longer makes the ledger refuse a source. Each rule is in its part below. The [research notes on the review repairs](/notes/2026-12-03-t036-retrieval-repairs.md) have the evidence.

Layout:

- `src/providers/exa/contract.ts` has `ExaConfigurationSchema`, `DOCUMENTED_EXA_CONFIGURATION`, the schema of an answer, `searchResultsOf`, `searchBodyOf` and `searchChargeMicroUsd`.
- `src/providers/exa/http.ts` has `errorTextOf`. It reads the envelope of an error of Exa.
- `src/providers/exa/index.ts` has `createExaSearchProvider(options)`. The options are `apiKey` and `configuration`, and the optional `ledger`, `now` and `fetch`. The provider has `provider`, `ledger`, `search`, `searchWithCounts` and `lastHeaders()`. It has no `extract`. The full content of a known link stays on the adapter of Parallel.
- `src/providers/http.ts` has `httpFailureCode`, `retryAfterMsOf`, `withoutSecret` and `headerValuesOf`. They were in `src/providers/parallel/http.ts`. The adapters of Cerebras, Jev, Parallel and Exa import them from the new file, so the four adapters agree. The file also has `startOfBody`. Since 2026-12-03 (T036), it has `ApiKeySchema` and `isProviderApiKey`. `ApiKeySchema` is the rule of the key of each hosted adapter, and `isProviderApiKey` states whether a value passes that rule. The worker uses it.
- `src/providers/sources.ts` has `startOf`, `BLANK`, `pageTitleOf` and `snippetOfParts`. They were private in the adapter of Parallel. The two adapters share them now. `createSourceSnapshot` is there also.
- `src/providers/retrieval/contract.ts` has the purposes, the configuration, the schema of the request, `normalizeQuery`, `uniqueQueries`, `retrievedResultsOf`, `mergeResults` and the types of a result and of an outcome.
- `src/providers/retrieval/index.ts` has `createRetrievalPolicy(options)`. A policy has `default`, `complementary` and `retrieve(request, context)`. `SWITCH_ONLY_CODES` is the set of the three codes that permit a switch only.
- `src/providers/index.ts` has `SearchOutcome`, `ExtractStatus`, `UnreadLink`, `ExtractOutcome`, and the optional members `searchWithCounts` and `extractWithStatus` of `SearchProvider`.
- `src/providers/parallel` has `extractWithStatus`, `unreadLinksOf`, `pageContentOf` and the limit `pageContentChars`.
- `src/worker/providers.ts` makes the policy in `makeProviders`. Its function `requiredKey` checks the three keys of the deployment. `src/worker/jobs.ts` has `WorkerProviders.retrieval`, and the branch job calls `retrieve`. `src/worker/index.ts` reads `EXA_API_KEY`, and its start log names the search adapters of the process.
- `tests/fixtures/exa` has 9 built answers: a success, an answer without a result, no answer before the limit of the adapter, a 400, a 401, a 429, a 503, an answer without highlights, and `search-refused-results.json`. That last answer has one result that the adapter returns, one with a relative link and one without visible text. It was built on 2026-12-01. No file comes from the live API. Each file states that in its member `source`. `tests/fixtures/parallel/extract-bounded.json` is a recorded answer of the live API of Parallel to a request that states a bound on the content of a page. `tests/fixtures/parallel/search-refused-results.json` is the built answer of the same form for Parallel.
- `tests/providers.exa.test.ts` has 91 tests and `tests/providers.retrieval.test.ts` has 130 tests. `tests/providers.parallel.test.ts` has 140 tests, `tests/worker.test.ts` has 145 tests and `tests/providers.test.ts` has 257 tests (counts of 2026-12-03).

The contract of Exa as the documentation states it. Each page was read on 2026-11-29. No call confirmed a value.

- The endpoint is `POST https://api.exa.ai/search`. The documentation states two forms of the key: the header `x-api-key`, and `Authorization: Bearer`. The adapter sends `x-api-key`. [Search quickstart](https://exa.ai/docs/search/quickstart.md)
- The body has `query`, `type`, `numResults` and `contents`. `numResults` is 1 to 100, and 10 is the default. The adapter asks for `contents: { highlights: true }`.
- The types are `auto`, `lite`, `deep-lite` and `deep`. The legacy types are `instant`, `fast` and `deep-reasoning`. [Search best practices](https://exa.ai/docs/search/best-practices.md)
- An answer has `results`. The OpenAPI document states no member of a result as required. The adapter reads `url`, `title`, `publishedDate` and `highlights`. `publishedDate` is "an estimate of the creation date". [OpenAPI document](https://exa.ai/docs/exa-spec.yaml)
- The quickstart shows `costDollars` and `searchTime` in an answer. The adapter reads neither.
- The prices for 1,000 requests of `/search` are $4 for `lite` and for `instant`, $7 for `auto` and for `fast`, $12 for `deep-lite` and for `deep`, and $15 for `deep-reasoning`. A request includes 10 results. Each result above 10 costs $1 for 1,000. A summary of a page that Exa makes costs $1 for 1,000 pages, and the adapter asks for none. [Pricing](https://exa.ai/docs/admin/pricing.md)
- The rate limit is in queries per second (QPS) for the team. `/search` has 10 QPS on the plan Starter, 25 on Developer and 50 on Growth. `/search` with the type `deep-lite`, `deep` or `deep-reasoning` has 5, 12 and 25 QPS. A call above the limit gets a 429. The plan Starter is free. It gives $10 in credits each month and $10 one time. It needs no payment method. [Billing](https://exa.ai/docs/admin/billing.md)
- The documentation states this latency: about 200 ms for `lite`, about 1 second for `auto`, about 4 seconds for `deep-lite`, 4 to 15 seconds for `deep`, and 12 to 40 seconds for `deep-reasoning`. [Deep search](https://exa.ai/docs/search/deep-search.md)
- An error has `requestId`, `error` and `tag`. `INVALID_API_KEY` is 401, `NO_MORE_CREDITS` is 402, `RATE_LIMIT_EXCEEDED` is 429, `SERVICE_OVERLOADED` is 503 and `INVALID_REQUEST_BODY` is 400. For a 429: "wait for `Retry-After` seconds when present, otherwise use exponential backoff". A 503 is "not processed and is not billed". [Error codes](https://exa.ai/docs/admin/error-codes.md)
- The reference states three headers of an answer: `x-request-id`, `x-exa-queued` and `x-exa-queue-ms`. [Search reference](https://exa.ai/docs/reference/search.md)

Decisions on the adapter of Exa:

- The adapter sends the request with the client of the runtime. It needs no package of the provider. Each call goes through `createProviderCaller` and the attempt ledger. The adapter does not retry.
- The request has `query`, `type` and `contents`. It has `numResults` only when the request states a maximum, and that maximum is at most 50. The port permits 50 results, and the service permits 100.
- The configuration maps the mode `fast` to the type `auto` and the mode `deep` to the type `deep`. `auto` is the default of the service and its documented balance of quality and speed.
- The time limit of a call is 15 seconds in `fast` and 30 seconds in `deep`. The limits keep a margin on the latency that the documentation states.
- The schema of an answer drops a member that it does not know, and it refuses a known member of another type. The OpenAPI document states no member as required, and a new member must not fail each call.
- A result gives no `SearchResult` in three cases: it has no `url`, its link fails `SourceUrlSchema`, or its highlights have no visible text. The other results stay. The reasons are those of the adapter of Parallel: the provider billed the request, and a new attempt gives the same links. Since 2026-12-03 (T036), `searchResultsOf` also states the number of these results in `SearchOutcome.refused`. `searchWithCounts` gives that outcome, and `search` gives its `results`.
- The highlights of a result are its snippet. A blank line separates them. The title is the title of the provider, or the host of the link when no title passes the contract. Since 2026-12-03 (T036), a title with U+0000 or with a lone surrogate also gives the host of the link, and the ledger accepts that source and its passage.
- `publishedDate` becomes `publishedAt` only when it is an ISO 8601 date-time that the contract permits. The documentation states the date as an estimate.
- Each HTTP status gives the code of the shared mapping. A 429 gives `rate_limited` with `retryAfterMs` when the answer states the header. A 401 and a 403 give `authentication_failed`. A 402 and each other 4xx give `provider_rejected`. A 408 gives `timeout`. A 5xx gives `provider_unavailable`. A connection that fails gives `provider_unavailable` with the detail `connection`.
- The message of an error states the `error` of the envelope with at most 200 code points, and its `tag` with at most 64. An answer without a message gives the start of its body. The key is replaced by `[redacted]`.
- `lastHeaders()` gives the status of the last answer, the headers that the configuration names and that the answer had, and `retryAfterMs`. The documented configuration names `x-exa-queued` and `x-exa-queue-ms`, and no header of a quota. The documentation states none.
- The provider states a charge as an estimate in `costDollars`. The adapter does not read it. It computes an estimate from the price list: the price of the type, and the price of the results above 10. The reservation before the call uses the maximum of the request, or 10.
- The key must have 1 to 4,096 visible ASCII characters. The adapter sends it in one header and states it nowhere else. A key of another form gives `adapter_error` with the detail `options.apiKey`, as in the adapters of Cerebras, Jev and Parallel. The adapter does not name the variable of the deployment, because it does not know it.
- The worker names the variable of the deployment (since 2026-12-03, T036). `requiredKey` in `src/worker/providers.ts` checks `CEREBRAS_API_KEY`, `PARALLEL_API_KEY` and `EXA_API_KEY` with `isProviderApiKey` before the worker makes an adapter. An empty key gives `"<VARIABLE> is not set. The live mode of the worker needs the key of the <provider> provider."` A key with a space, a line end, another character that is not visible ASCII, or more than 4,096 characters gives `"<VARIABLE> is malformed. A key has 1 to 4,096 visible ASCII characters, with no space and no line end. The live mode of the worker needs the key of the <provider> provider."` Each error has the code `adapter_error`, the operation `configure`, `sent: false` and the detail with the name of the variable. The entry of the worker prints `The worker did not start. ProviderError: ` and the message, and it ends with the status 1. Each message is one fixed sentence, so it states no part of the value. Before that date, a malformed key of any of the three variables gave `options.apiKey must be the key of the provider: ...`, which names no variable.
- The key of Exa is optional. Without a value, or with an empty value, the worker makes no adapter of Exa. A value of spaces only is a malformed key, and it stops the start of the worker.

Decisions on the retrieval policy:

- The purpose of a query selects one provider. `broad` is a query on the topic, `semantic` is a query that needs its meaning, `niche` is a difficult query or a query that few pages cover, and `independent` is a search for sources that do not depend on the other sources. The documented configuration maps `broad` to Parallel and the three other purposes to Exa. A request without a purpose is `broad`.
- A query goes to the other provider in two cases only: after a failure of the first, and as a hedge of a critical gap. So no query goes to both providers by default.
- A query states its purpose through `queryPurposes` in the input of a branch task. The branch job reads it and gives the purpose of each query to `retrieve` (`plannedQueries` in `src/worker/jobs.ts`). A purpose that is not one of the four is `broad`. T023 is done: the plan states the purposes (`queryPurposesOf` in `src/research/runs/queries.ts`), and the research loop states them in each task of a branch. Before T023, no caller stated a purpose, so each query was `broad` and went to Parallel.
- The mode is `fast` unless the request states `deep` with the gap that it closes. The schema of the request refuses `deep` without `gap` (`invalid_input`, detail `request.gap`).
- The branch job of the worker sends each search in `fast`. Before this result, the branch job sent the mode of the run (`run.request.mode`). A run in the mode `deep` sent `advanced` to Parallel for each query of a branch. That mode costs five times `fast` and takes about 3.5 times longer (T021). T039 is done: a task that states the gap of a material question makes the branch job send `mode: "deep"` with that gap, and a critical task sends `critical: true`, which starts the hedge (`src/worker/jobs.ts`).
- One retrieval makes at most `limits.attempts` calls. The documented value is 2. A call that failed counts, and a call that hedges another counts.
- After `authentication_failed`, `provider_rejected` or `invalid_response` on the first call, the policy sends the query to the other provider one time and with no delay (since 2026-12-03, T036; spec.md §7.3). The policy makes no new attempt on the provider that failed. The rule is `SWITCH_ONLY_CODES` in `planAfter`. The switch needs another provider, an attempt that is left, the time before the deadline and the budget. When one of them is missing, the retrieval throws the error of the first call. When the call to the other provider fails too, the retrieval throws the error of that call, and each provider got one call. A 402 gives `provider_rejected`, so an account without credits gets one call to the other provider and no new call on its own.
- The rule of the switch needs the limit of two attempts. The switch comes only after a call of kind `first`, and no attempt is left after it. So the policy needs no memory of the provider that failed. If `limits.attempts` grows above 2, the policy must keep that memory, or a third call can go back to the provider that failed (T050).
- Before 2026-12-03, those three codes got no new attempt at all. A failure of Parallel with 401 gave 0 requests to Exa, also when Exa was configured and the budget permitted the call. That contradicted acceptance item 4 of T036 and `.env.example`.
- A call that someone cancelled gets no new attempt, also when its failure has one of the three codes. A local failure gets none: `invalid_input`, `invalid_context`, `ledger_unavailable` and `adapter_error`. A hedge counts as a call. When the hedge is in flight at the failure of the first call, no attempt is left, so the retrieval ends with the error of the hedge when the hedge fails too.
- After a failure that can succeed on a new call (`timeout`, `rate_limited`, `provider_unavailable`), the policy reads the delay that the provider stated:
  - A stated delay of at most `maxRetryDelayMs` (5,000) gives a new call to the same provider. The policy waits for that delay and for a jitter of 0 to `jitterMs` (500).
  - Without a stated delay, the policy switches to the other provider. Without another provider, it makes a new call to the same provider after `backoffMs` (500) and the jitter.
  - A stated delay above `maxRetryDelayMs` gives a switch, and no new call without another provider.
- A new call starts only when its delay and `minAttemptMs` (2,000) fit before the deadline of the context. So a new attempt needs time and budget (spec.md §4.4). With at most one new attempt, the exponential backoff of spec.md §7.2 has one term here.
- The hedge serves a critical gap only (spec.md §4.4). The request must state `critical: true`, the policy must have two providers, and an attempt must be left. When the first call has no answer after `hedgeDelayMs` (2,000), the other provider gets the same request. The first answer wins, also an answer without a result. The policy then ends the other call and records it as `cancelled`, or as `succeeded` when it ended first.
- The hook `reserve` pays for each call before it starts. It gives the handle of the reservation of the call, or `undefined` when the budget admits no call. The policy makes no reservation of its own. When the budget refuses the first call, the retrieval gives no result and states `refusedBy: "budget"`. When it refuses a new call, the retrieval throws the error of its last call.
- `RetrievalOutcome` states the results, the count of the results that the contract refuses, the count of the repetitions, the calls and the duration. Each call states its provider, its kind (`first`, `retry`, `switch` or `hedge`), its outcome, its duration, its number of results and its wait.
- `refused` is the number of results of the search that gave no source (rule of 2026-12-03, T036). It has two parts, and they have no common result. The first part is the count of the adapter of the call that won. An adapter leaves out a result with a link that the contract refuses or with a snippet without visible text, and `SearchOutcome.refused` states their number. The second part is the number of results that the adapter returned and that `retrievedResultsOf` refuses. The adapters of Parallel and of Exa give the first part through `searchWithCounts`. An adapter without that member gives 0. The branch job adds `refused` to `skipped` for each query, and the result of the task of the branch states that sum. Before 2026-12-03, the adapters dropped those results before the policy could count them, so `refused` was 0 with the two hosted adapters. A call that failed gives no count. A hedge that was still in flight gives none, because the policy drops its results.
- No recorded answer of a search has a refused result. The 16 recorded answers of Parallel have 170 results, and `SourceUrlSchema` refuses no link and no page is without excerpt. Exa has no recorded answer. So the tests of the count use one built answer for each adapter (`search-refused-results.json`: 3 results, 1 that the adapter returns and 2 that it refuses). The member `source` of each file states that it is built.
- The policy normalizes a query before dispatch: the composed Unicode form NFC, one space for each run of whitespace, and no space at an end. The case stays. `uniqueQueries` removes a repetition in a list of queries. The branch job applies it to the queries of its task.
- The policy removes a repetition after retrieval. A result repeats a source when its canonical link and its content hash are those of a result before it. Two links are two sources when their canonical links differ. The canonical link keeps the path, the query and a fragment that has content. So two versions, two date ranges or two editions stay separate. The same link with another snippet is another capture.
- A result whose snippet is at two or more distinct links is a repetition. It ranks after the other results, and it states `repeated: true`.
- A `RetrievedResult` keeps the time of retrieval, the date of publication when the provider stated one, the SHA-256 digest of the snippet, the exact snippet, the canonical link and the rank of the provider. `captureType` is `search_excerpt`: the snippet of a page is not a passage of a source that a reader inspected. Only `extractWithStatus` gives `full_content`.
- The policy has no ranker of a primary source. It ranks the repetitions last only. The type of a source (an official document, original research or direct data) needs the classification of the decision provider (T040).
- The policy has no circuit breaker. It makes the first bounded retry only (T050).
- Without `EXA_API_KEY`, the live mode of the worker makes no adapter of Exa. The policy then has Parallel only, and it uses `ONE_PROVIDER_RETRIEVAL_CONFIGURATION`. With the key, the policy uses `DOCUMENTED_RETRIEVAL_CONFIGURATION`. A custom configuration that names the role `complementary` refuses the start of the worker when the adapter of Exa is absent. The fixture mode and the corpus mode use the configuration for one provider.
- A long query does not reach the two providers in the same form. Parallel gets its first 200 code points, and Exa gets the whole query (at most 4,000 code points).

Decisions on the two findings of Parallel:

- `SearchProvider` has the optional member `extractWithStatus`. It gives `ExtractOutcome` with `snapshots` and `unread`. An `UnreadLink` has its `url` and one of four statuses. `provider_error`: the provider states an error for the link, with its `error_type` and its HTTP status when it stated them. `no_text`: the answer states the page, and the page has no source text. A page whose full content is only a description of an image has that status since 2026-12-03 (T036). `repeated_link`: an earlier link of the request gave the snapshot of the same page. `missing`: the answer states neither a page nor an error. Each link of the request is the link of a snapshot or is in `unread`, once.
- `extract` of the adapter of Parallel gives the snapshots of `extractWithStatus`. A caller that needs no status reads it as before.
- `limits.pageContentChars` bounds the content of a page in an extraction. The documented value is 50,000 code points. The schema permits at most 262,144, which is a quarter of the limit of the store (1,048,576 bytes). The request states `advanced_settings.full_content.max_chars_per_result` with that value. The adapter also cuts a page that the provider states above the bound.

Parts that remain unverified. No call went to the API of Exa. Each item of the contract and of the pricing needs the key of Exa and calls to the live API (T038).

- Each value of `DOCUMENTED_EXA_CONFIGURATION`: the endpoint, the header, the request fields, the types, the prices, the limit of 100 results, and the latency that the documentation states for each type.
- The body of an answer without a result. `search-empty.json` is synthetic.
- Whether a 429 sends `Retry-After`. The built answer has none.
- The bodies of an answer with 500, 502 and 503. Only the envelope is documented. Whether a 503 and each other failed call are billed. The charge of a failed call stays `uncertain` in the ledger.
- The latency of each type. The documentation states about 1 second for `auto`. The limits of the policy (`minAttemptMs`, `hedgeDelayMs`) rest on that statement and on the measures of Parallel (T021).
- The prices on the account of the project. The prices here are those of the page of 2026-11-29. The quota of the account and its spend limit are not known (T037).
- The headers `x-exa-queued` and `x-exa-queue-ms`. The documentation states them. No answer was seen.
- The form of an answer of the type `deep`. A test scripts it.
- Whether the service accepts the legacy types `instant`, `fast` and `deep-reasoning`.
- Which form of the key the service accepts: `x-api-key`, `Authorization: Bearer`, or both.
- Whether the service honors `numResults` above 10, and how it bills the results above 10.
- The size of the highlights of a result against the limit of 1,000 code points of a passage (T108).
- A result without `url`: the OpenAPI document permits it. No answer was seen.
- The hedged latency of the tail on a critical gap. The tests use scripted adapters and a clock that does not move.
- On the live API of Parallel: a scanned document and a file that the provider refuses for its size in an extraction, and the bound of 50,000 code points in a request of the adapter. The live API cut three pages at exactly 2,000 code points on 2026-11-29, when a raw request stated that value (T021).
- A recorded answer of a search with a link that the contract refuses, or with a snippet without visible text, on Parallel and on Exa (2026-12-03). No recorded answer has one. The tests of the count `refused` use one built answer for each adapter.
- Whether an excerpt of an answer of a search of Parallel carries the markup `<img>` of a page of an image (2026-12-03). The adapter cleans the answers of an extraction only. No recorded answer of a search has the markup.

Evidence of the first result, on 2026-11-30. The counts are those of that day. The repair of 2026-12-03 changed the five test files. The list after this one has the counts of the repair.

- `tests/providers.exa.test.ts` has 90 tests. Acceptance item 1: the built answers for a success, an answer without a result, no answer before the limit, a 429 and a 503. Each file of `tests/fixtures/exa` is the input of a test. The adapter sends the key in one header, and no message of an error states it.
- `tests/providers.retrieval.test.ts` has 103 tests on scripted adapters and a clock that does not move. Acceptance item 2: a query goes to one provider for each of the four purposes, and to the other provider only after a failure or as a hedge. Acceptance item 3: a request without a mode is `fast`, and `deep` without `gap` gives `invalid_input`. Acceptance item 4: a stated delay gives a retry with a jitter, a timeout and a 5xx give a switch, and no new attempt starts when the time does not fit. Acceptance item 5: 12 pairs of two links (9 pairs of two sources and 3 pairs of one source) state what merges and what stays separate. Acceptance item 6: each result keeps its time, its date, its digest, its text and its rank, and a repetition ranks last.
- The same file has 13 tests on the policy with the two real adapters and recorded answers. A 429 of Parallel with `retry-after: 0` gives a second call to Parallel. A timeout and a 5xx of Parallel give a call to Exa.
- `tests/providers.parallel.test.ts` has 136 tests. Two tests on a recorded answer of the live API of 2026-11-29 prove the typed status. The recorded answer `extract-bounded.json` proves the cut of a page above the bound.
- `tests/worker.test.ts` has 87 tests. The live mode without `EXA_API_KEY` starts with Parallel only. With the key, a failed search of one provider goes to the other. The branch job searches each distinct query once in the mode `fast`, and the result of the task states the calls of the retrieval. Two tests prove that the entry of the worker gives the configuration of Exa and the configuration of the policy of the caller to the adapters.
- The report of `bun test` on the root suite has 2,049 tests in 21 files, with 0 failures and 0 tests skipped. No group has two tests with one name.
- `bun run typecheck` passes on the final tree. `bun run verify` passes on a copy of the final tree: 2,051 tests, 0 fail, in 113 seconds.
- Mutation check in the added lines of `src` (`evidence/mutation/` of the work session of T036): 635 mutants in the 11 files of the providers that have one, and 44 mutants in the 3 files of the worker. 602 mutants are detected. 71 survivors have a reason in `evidence/mutation/survivors.json`. 6 mutants stopped without a summary of the tests (a hang or a crash, which is a detection). 26 survivors of the first passes died after 13 new tests and new assertions. One of them was a gap and not an equal mutant: without `Math.round`, a `retry-after` value such as `1.005` gave no delay, because the product by 1,000 is a little below an integer. Two cases in the table of `retryAfterMsOf` prove the delay now.

Evidence of the repair, on 2026-12-03. The counts of the tests are in "Layout" above.

- The other provider after a failure. In `tests/providers.retrieval.test.ts`, the group `a new attempt after a failure` has 49 tests. For each of the three codes and in each direction, `%s from <first> switches once to <other> without a delay` states that the first provider got one call, that the other provider got the same request one time, and that the policy made no wait. `%s keeps the first error when a switch cannot start` covers three cases: the policy has one provider, the deadline is too close, and the budget refuses the switch. In each case, the retrieval throws the error of the first call and the other provider got no call. `%s from <first> and a failed switch to <other> end the retrieval after two calls` states that a failure of the other provider ends the retrieval with the error of that call, and that each provider got one call. `%s at the moment of a cancellation of the caller gets no switch` covers a cancellation that arrives with the failure. In the group `the policy with the adapters of Parallel and of Exa` (21 tests), six tests with the two real adapters prove the switch for a 401, for a 400 or a 422, and for an answer with the status 200 and a body of another form. Each result then comes from the other provider, and the attempt ledger records one failed attempt and one attempt that succeeded. The test `a request that Parallel refuses switches to Exa` states the rule with the recorded answer `search-422.json`. Before the repair, a test with nearly that name stated the opposite.
- The count `refused`. `tests/providers.parallel.test.ts` and `tests/providers.exa.test.ts` prove that each adapter leaves out a link that is not a source and a snippet without visible text, and that it states 2 for the built answer `search-refused-results.json` (3 results, 1 that the adapter returns). `tests/providers.retrieval.test.ts` proves that the policy states `refused: 2` with each adapter. `tests/worker.test.ts` proves that the branch job stores `skipped: 4` when its two queries get that answer (`the branch job sums hosted search refusals in its stored result`). The built answer is not a recorded answer, so acceptance item 3 of that block is open (T038).
- The key. `tests/providers.parallel.test.ts` proves the rule of `ApiKeySchema` on a table of values, and that `isProviderApiKey` gives the same answer for each value. `tests/worker.test.ts` proves the rule for each of the three variables. Seven defects stop `makeProviders`: a space inside the value, a line end, a space at an end, a text of spaces only, a control character, a character that is not ASCII, and more than 4,096 characters. Each error has the name of the variable in `detail`, its message is one fixed sentence, and no message states a piece of the value. A key of 4,096 characters starts each adapter, and each adapter sends its key unchanged. Six tests on the entry of the worker prove that the process prints that one sentence for a key with a space and for a key with a line end, and that it ends with the status 1.
- The image. `tests/providers.parallel.test.ts` proves the rule with the recorded answer `extract-success.json`: the page of the link that ends in `.png` gives no snapshot, the answer gives 6 snapshots, and the link of the image has the status `no_text` in `extractWithStatus`. Of the 14 pages of the 3 recorded answers of an extraction, only that page has the markup of an image. Two other tests use pages that are built from the recorded pages. One proves that the adapter removes the markup from the content and the excerpts of a page with other text. One proves the cases of `pageContentOf`: a tag with no end, a pair in text or across lines, a pair in capitals, a closing tag with no start, a pair in each part of an excerpt, a description only in an excerpt, a word that starts like the tag (which stays), and the cut of the text that stays at the bound.
- The title. `tests/providers.test.ts` proves, for each capture type, that a title with U+0000 or with a lone surrogate gives the host of the link, and that a title without that text stays as it is. `tests/providers.retrieval.test.ts` proves the rule with the two real adapters, and that the ledger accepts the two sources and their passages. The two tests of the group `the evidence batch with a text that the store cannot keep` in `tests/worker.test.ts` still pass.
- Red check. The five final test files ran against the source of the base revision `df6d5e3` in a scratch copy, on 2026-12-03 in the two work sessions, with the same result. 48 tests fail there: 2 in the file of Exa, 11 in the file of Parallel, 24 in the file of the retrieval policy, 1 in `tests/providers.test.ts` and 10 in `tests/worker.test.ts`. The file of Parallel needs a shim for the two new exports of `src/providers/http.ts`: without it, the file does not load and Bun runs one test. With the shim, one of its 11 failures comes from the shim, in the test of the rule of a key. Each new test fails without the change of the source.
- Mutation check on the final tree (two runs of 2026-12-03 with the same result; `evidence/probes/mutation.py` in the evidence of each work session): 20 mutants in 6 files of `src`, on the rules of the five blocks. 19 mutants are detected. One mutant survives: `planAfter` without the test of the kind of the call. That mutant is equal under the limit of 2 attempts, because `planAfter` gives no plan when no attempt is left, and only the first call leaves one.
- The checks on the final tree. The five test files of the task pass: 763 tests, 0 failures and 0 tests skipped (91 in the file of Exa, 140 in the file of Parallel, 130 in the file of the retrieval policy, 257 in `tests/providers.test.ts` and 145 in `tests/worker.test.ts`). `bun run verify` passed two times on a copy of the final tree: the typecheck of the root package and of the web client, 2,883 tests of Bun with 0 failures, the tests of Python and the check of `modegolden`, in 425 seconds and in 423 seconds. The first run of the day ended with one failure in `spikes/absurd-coordinator/testing/pg.test.ts`, a file that this task does not change. Under the load of the whole suite, the supervisor of a throwaway cluster got SIGTERM in the window before its handler for that signal exists (see the update of 2026-12-03 in "Absurd coordinator spike"). The test passed in 95 runs alone, with and without a load on the machine, and in the next run of `verify`. The root suite also passed in a copy of the tree: 2,679 tests in 33 files. This task changed no file of the spike; the repair is the work of T124.

Work for later tasks:

- T037 (operator): the key of Exa. The plan Starter is free and needs no payment method (documentation). The limit is 10 QPS for `/search`.
- T038: record the answers of the live API for each part that remains unverified above, and replace the built answers by recorded answers. Two items came from the repair of 2026-12-03. 1) A recorded answer of a search with a link that the contract refuses and with a snippet without visible text, on Parallel and on Exa. The adapter tests then use it, and that closes acceptance item 3 of the block `retrieval-refused-count-with-hosted-adapters`. 2) Whether an excerpt of an answer of a search of Parallel carries the markup `<img>` of a page of an image. If an answer has it, `searchResultsOf` cleans the excerpts and a test with that answer proves it.
- T023 is done (2026-12-03). The first broad search is the task of the speculative branch, and the branch job sends it through `retrieve` with the purpose `broad` (`speculativeInput` in `src/worker/research-loop.ts`). The research loop removes the repetitions of the normalized queries of the run before it admits a task of a branch (`freeQueries` in the same file). The branch job removes them inside one task only.
- T039 is done (2026-12-03). The follow-up of a gap sends `mode: "deep"` with `gap`. A critical gap sends `critical: true`, which starts the hedge.
- T111 (round m4, the finding `retrieval-full-content-extraction-step`): no step of the worker calls `extractWithStatus`, so the worker has no passage of an inspected page of a source. The step fetches the full content of a source whose excerpt is insufficient for an important document. It is off by default, and the exit of Milestone 2 does not need it. T023 and T039, its dependencies, are done.
- T025 is done. `reserve` is the point where the budget admits a call or refuses it. With a ledger that has `reserveSearch`, the worker gives the budget of the run to the policy (`searchBudgetOf` in `src/worker/providers.ts`). A ledger without it gives a random handle to each call. The result of a branch task states `refusedByBudget`.
- T040: rank a primary source above a repetition. The policy marks the repetitions only.
- T049: the admission control counts the calls to each provider. Exa states 10 QPS on the plan Starter for `/search` and 5 QPS for the deep types. Parallel states 600 requests in 60 seconds (T021). `RESEARCH_MAX_SEARCH_INFLIGHT` is 64 in `.env.example`. A call takes about one second, so 64 calls in flight can reach 64 queries a second. That is above the limit of each provider.
- T050: a circuit breaker for a provider that fails on each call of a run. The policy makes one new attempt only. The same task owns the memory of the provider that failed, if the limit of the attempts grows above 2.
- T108: the size of the highlights of a result of Exa is not known (see the parts that remain unverified). The limit of a passage is 1,000 code points. The label of a passage for the model of extraction is "passage of source N" for a search snippet and for a full page (`extractionUser` in `src/providers/generation/prompts.ts`). The branch job makes one passage with the snippet of a result in `capturesOf` (`src/worker/jobs.ts`).

Open questions:

- A critical gap has two calls at the most. When its first call fails after the hedge started, no attempt is left. Is that the correct use of the second call, or must the hedge need a third?
- The type `deep` of Exa costs $12 for 1,000 requests and takes 4 to 15 seconds. `deep-lite` has the same price and takes about 4 seconds. The configuration states `deep` for the mode `deep`. The live API must show which type gives the better results for a gap.
- A configuration can map the mode `fast` of Parallel to `turbo`. The size of its excerpts is not stable (T021), so the documented configuration maps it to `fast`.
- The request to Parallel keeps one query and no `objective`. The two forms share 44% to 53% of their links, and no sample has a label of relevance. A change of `SearchRequest` needs a measurement with labels.
- A repetition is an exact text at two links. A copy with small changes is not a repetition for the policy. The independence group of the evidence domain (T040) covers that case.
- The adapter reads the rate limit of Exa from no header. The documentation states no header of a quota, so a scheduler must count the calls itself.

## 2026-11-28

### Run domain

Built on 2026-11-28 (task T010). The numbers below are those of that day.

Decisions:

- `src/research/runs` is pure domain code. It reads no file, no network and no clock. Its one import from outside the directory is `CONTRACT_LIMITS` from `src/service/validation/limits.ts`, which imports nothing.
- A run has the statuses `queued`, `researching`, `synthesizing` and `verifying`, and then one terminal status: `completed`, `partial`, `failed` or `cancelled`. A client can cancel a run in each status that is not terminal. `researching` cannot change to `partial`, because a partial result needs a report. `queued` cannot change to `failed`.
- A terminal run is frozen. Each transition gives `terminal_immutable`. A change to the status that the run already has changes nothing, so a durable replay can apply an event two times.
- A run changes to `synthesizing` only with a stop reason (`stopResearch`). The stop reason is written once.
- A retry of a terminal run is a new queued run with `retryOfRunId`. The earlier run does not change. The retry passes admission again.
- Admission (`admitRun`) checks a create request in a fixed order: owner, request, topic, mode, `optimizeFor`, harness, tuning values, writer mode, cost limit, wall clock, research deadline. Each rejection has a stable `code` and a `path`. A limit that is too low also has `minimum`, the least accepted value.
- The topic rule of admission is the topic rule of the contract. The length counts Unicode code points, and a topic without a visible character is not valid.
- Each effective limit is the lower of the preset value and the value of the client. A value that the client omits gives the preset value. The research deadline also leaves the time for synthesis and verification inside the wall clock.
- Admission rejects a limit that cannot cover the minimum work and the finalization reserve. The least wall clock is the minimum research time plus the time budget for synthesis and verification. The least cost is the minimum research cost plus the estimated synthesis of the selected writer plus the estimated verification. The cost compares in micro-dollars.
- The run stores its request and its configuration (the research model, the writer mode with its model, the effective limits and the calibration settings) as sealed objects.
- The domain has six stop reasons: `sufficient`, `low_expected_value`, `deadline`, `budget`, `user_finalize` and `degraded`. The contract publishes five of them. It has no `low_expected_value`.
- `RunPolicy` has the writer modes, the research model, the SOTA writer model, the calibration settings and optional ceilings by mode. The default writer uses the research model. The `sota` writer needs a model in `frontier` of the policy.

Evidence:

- `tests/runs.test.ts` has 143 tests for the 8 acceptance items of T010. Types in that file make `bun run typecheck` fail when a status, a stop reason or the input of the service drifts apart from the domain.
- A mutation check changed one rule at a time in the four files of the domain. Each of the 142 changes made at least one test fail.
- The ceiling limits of the presets equal the example of `/v1/capabilities` in `src/api/openapi.json` and `capabilitiesFixture.limits`. A test compares the three sources.
- The record is the [research note of T010](/notes/2026-11-28-t010-run-domain.md).

Work for later tasks:

- T014: the service calls `admitRun`, `requestFinalize`, `cancelRun`, `stopResearch` and `transition`. It builds `RunPolicy` from the deployment configuration and supplies the identifier and the creation time of a new run. The service has no second copy of a rule. The HTTP API of spec.md §8.3 has no retry endpoint. `retryRun` is in the domain for a later use case.
- T015: the contract gets a stop reason for low expected value, or the specification defines a conversion at the boundary of the dossier. Until then, the adapter cannot return a run with `low_expected_value`.
- T025 and T059: the values `minimumResearchMs`, `minimumResearchCostUsd`, `synthesisCostUsd` and `verificationCostUsd` in `presets.ts` are proposals. Tune them with measured prices and latencies, and change the tables `LEAST_COST` and `LEAST_WALL_CLOCK` in `tests/runs.test.ts` in the same result.

Open questions:

- A cancelled run has no stop reason. The contract has no value for a cancel action.
- A run can fail only from `researching`. A queued run that cannot start must pass through `researching`.

Later results:

- 2026-11-29, T014: the research service calls `admitRun`, `requestFinalize`, `cancelRun`, `stopResearch` and `transition`. See the section "Research service".
- 2026-11-30, T015: the contract has six stop reasons. `low_expected_value` is a reason of a run and not of a dossier. The type `DossierStopReason` has the other five.
- 2026-12-02, T096: `DEFAULT_CAPABILITIES` is gone from `src`. `getCapabilities` in `src/api/routes.ts` returns `service.getCapabilities()` when the handler has a service. Without a service, the capabilities come from the environment of the process (`deploymentCapabilities` in `src/api/configuration.ts`).

### Report domain

Built on 2026-11-28 (task T012). The numbers below are those of that day.

Decisions:

- `src/research/reports` is pure domain code. It reads no file, no network and no clock. Its one import of a value from outside the directory is `CONTRACT_LIMITS` from `src/service/validation/limits.ts`. The run domain and the evidence domain supply types only.
- The `offset` of a chunk of a draft counts Unicode code points from the start of the draft. `reassembleDraft` takes the chunks in any order. A chunk that the draft already has changes nothing, so a replay gives the same text. A gap, an overlap with other text and a chunk of another version are errors.
- A draft has one of four statuses: `unverified`, `pending`, `verified` and `partial`. A draft is `verified` only when the result of the pass is finished, no material unsupported claim is open, each citation resolves and the text is complete. The contract publishes `verified` and `partial` only. An artifact of an `unverified` or `pending` draft is `partial` and has the label `unverified`.
- A fallback report has the label `degraded`. It is `verified` only after the same citation checks that a report of a writer passes.
- A citation is `S` and a number without a leading zero, in brackets: `[S1]`. A group, a range or a lowercase form resolves to no source. A bracket in code is text.
- `buildReportArtifact` gives an artifact only when each citation resolves (`unknown_citation`) and at least one citation exists (`no_citations`). A complete draft has a section `Executive summary` and a section `Direct answer` with text (`missing_section`).
- The title is the first heading of level 1 that is not a required section. Without such a heading, the question is the title.
- The report domain writes the sections `Caveats`, `Coverage limitation`, `Sources` and `Research date`. It removes the sections `Sources`, `Source list`, `References`, `Bibliography` and `Research date` of the writer. The source list has each cited source one time, in the order of its number.
- A report states a coverage limitation when the writing was interrupted, or when the research stopped for `deadline`, `budget`, `user_finalize` or `degraded`.
- Each line that the report domain writes is plain text. Inline markup stays text, and a URL stays text.

Evidence:

- `tests/reports.test.ts` has 61 tests for the 5 acceptance items of T012. One test builds 196 artifacts from all the combinations of origin, completion, result and stop reason.
- A mutation check changed one rule at a time in the seven files of the domain. Each of the 324 changes made at least one test fail.
- The record is the [research note of T012](/notes/2026-11-28-t012-report-domain.md).

Work for later tasks:

- T024: the instructions of the writer follow the contract of the report domain. The writer adapter yields chunks with offsets in code points and makes the draft with `draftFromChunks`. It builds the artifact with `buildReportArtifact` only.
- T016: a batch of `report.delta` sends each chunk unchanged, and the contract names the unit of the offset.
- T027: the reducer of the web client counts the offsets in code points.
- T023: the terminal status of a run agrees with its final report.

Open questions:

- The report domain has no rule for a URL that the writer model wrote and that is not the URL of a captured source.
- The scan of Markdown does not recognize an indented code block, a setext heading and an HTML heading.
- The citation checks of Milestone 1 are in `citationVerification`. The claim checks of `research.verify` arrive with T042.

Later results:

- 2026-11-29, T024: the writer adapter yields chunks with offsets in code points. It makes the draft with `draftFromChunks` and builds the artifact with `buildReportArtifact`. See the section "Report writers".
- 2026-11-29, T024: the report domain refuses an address that is not the address of a captured source. The error is `unknown_url`. That closes the first open question above.
- Update of 2026-12-01 for the repair of T012: the executive summary of a fallback report writes the line of a claim one time. Before that date, the summary wrote the first claim of each group. A group is a required question with the claims that answer it, or the claims that answer no required question. `consolidate` merges the raw claims with the same normalized text into one claim, and that claim keeps the required questions of each of them. So one claim was the first claim of two groups. The ninth review of 2026-11-30 saw one sentence two times in 6 of the 8 fallback reports of its record. Since the repair, the line of a claim stays at the first group that selects the claim, and a `Set` holds the identifiers of the claims written. The direct answer keeps the claim under each question that it answers. `tests/reports.test.ts` has 74 tests since the repair (61 at the first session of 2026-11-28, and 70 at the base `c16de3a`). A mutation check with 19 mutants detects 18. The mutant that knows a claim by its text is not detected, because a dossier of the ledger has one claim for each normalized text. The note is `/notes/2026-12-01-t012-fallback-summary-repair.md`.

### Evidence domain

Built on 2026-11-28 (task T011). The numbers below are those of that day.

Decisions:

- `src/research/evidence` is pure domain code. It reads no file, no network and no clock. Its imports from outside the directory are `CONTRACT_LIMITS` from `src/service/validation/limits.ts` and types from `src/research/runs/index`.
- A run has one evidence ledger. `appendBatch` appends the sources, the passages and the raw candidate claims of one branch worker. Only `consolidate` changes the canonical claims. `freezeDossier` makes the dossier of version 1, and no contribution changes it after the freeze.
- A claim is identified by its normalized text (no whitespace at the ends, one space for each run of whitespace, lower case). Only an exact match merges. The lexical similarity proposes candidates for a semantic check and merges nothing. The decision provider makes that check.
- Statements that differ in date, value, unit, denominator, negation, entity or geography stay separate claims.
- The replay of a batch changes nothing. A batch identifier that the ledger applied gives `duplicate`. A source is its canonical link with its content hash. A passage is its source, its page and its normalized text. A branch stores a candidate claim once.
- A passage must occur in the captured content of its source. Only whitespace can differ. A rejected passage rejects each candidate claim that cites it and no other claim.
- The status of a claim is `refuted`, `contested`, `supported` or `open`. The same excerpt of more than 40 UTF-16 code units counts once on all hosts. Two independent sources of tier `primary` or `secondary` give high support, unless the newest source is more than 5 years old.
- Incompatible claims get one contradiction group with the passages that make them incompatible. The ledger averages nothing. A group keeps its identifier while it grows, and no identifier names two groups in a run.
- `consolidate` compares each value of its result with the ledger. A change can come without a card event: a link that gets one more candidate claim, or a new value of a factor of the rank.
- The rank of a finding card is the sum of four weighted factors: novelty, materiality, diversity and support. A refuted claim has no card. A changed claim updates its card in place with the next version.
- The citation index of a frozen dossier is `citations[i]` with the identifier `S<i + 1>` for `sources[i]`. The report domain gives the same identifiers.
- Each length and each offset of the domain counts Unicode code points, as the contract does. The 40-unit rule of the independence key counts UTF-16 code units, as the upstream ledger does.

Evidence:

- `tests/evidence.test.ts` has 194 tests for the 9 acceptance items of T011 and for the rules of the upstream ledger. Types in that file make `bun run typecheck` fail when a type of the domain drifts apart from the contract.
- A mutation check changed one rule at a time in the nine files of the domain. Each of the 312 changes made at least one named test fail.
- The record is the [research note of T011](/notes/2026-11-28-t011-evidence-domain.md).

Work for later tasks:

- T013: the tables of the evidence use the identity keys of the ledger. The ledger and the card events of one consolidation commit in one transaction.
- T014: the application operations for evidence call `appendBatch`, `setPlan`, `consolidate` and `freezeDossier`. The service copies no rule of the domain, and it sets `cardLimit` at the creation of the ledger.
- T018: the `quote` and the text of a claim of an extraction answer follow the rules and the bounds of the ledger.
- T023: the coordinator runs the consolidation for a group of batches. Its cost grows with the size of the ledger. A result that arrives after the freeze is for diagnostics only.
- T040: `independenceGroup` of a source snapshot makes the independence group. `proposeMergeCandidates` proposes pairs and merges nothing.

Open questions:

- The interface `ResearchDossier` of spec.md section 6 lists neither `contradictionGroups` nor `citations`.
- `independenceGroup` of a source snapshot is not part of the independence key (T040).
- Each identifier of the ledger follows the commit order of the batches. The identifier of a contradiction group follows the commit order of the consolidations.

Later results:

- 2026-11-28, T102: section 6 of `spec.md` lists `contradictionGroupIds`, `contradictionGroups` and `citations` as required members of the dossier. The types in `src/research/evidence/types.ts` have the three members as optional until T104.
- 2026-11-28, T013, and 2026-11-29, T014: the store on PostgreSQL and the research service put the domain to use. See the sections "Store on PostgreSQL" and "Research service".

### Provider adapters

Verified on 2026-11-28 by T017. The adapters are in `src/providers`. Source: the [research note of T017](/notes/2026-11-28-t017-provider-adapters.md).

- `SearchProvider.search` and `extract` take the `CallContext` as the second argument, and not a signal that spec.md §9 shows. The context has the deadline, the signal, the run, the task, the trace and the reservation of the call.
- Each call of each adapter goes through `createProviderCaller`. It checks the `CallContext`, records the attempt and its reservation in the ledger before the call, ends the call at the earlier one of the deadline of the stage and the limit of the adapter, and records the outcome, the usage and the charge after the call. An adapter does not retry, queue or schedule.
- Each adapter throws a `ProviderError` with one of seven codes: `invalid_input`, `invalid_context`, `cancelled`, `timeout`, `invalid_response`, `ledger_unavailable` and `adapter_error`. Only `timeout` is retryable, and the scheduler decides.
- A charge is `reported`, `estimated`, `uncertain` or `none`. A reported charge replaces an estimate. A call that reached the provider and stated no charge keeps its reservation as an uncertain charge. `UsageSummary` keeps reported charges, estimates, uncertain charges and pending reservations apart. Each amount is an integer count of micro-USD.
- Each source snapshot passes `SourceSnapshotSchema`. A link must be an absolute http or https link without a user name or a password.
- `createFixtureProviders` gives deterministic adapters for a fixture set. The set has an answerable question, an ambiguous question and a question with insufficient evidence. The mode is labeled `FIXTURE MODE: stored test fixtures, not live providers`, and it throws `FixtureModeRefusedError` in production.
- The clock of the fixture mode stays at 2026-11-27T12:00:00.000Z. A test or a process that measures time with another clock passes that clock with the option `now`, and it gives the same clock to each adapter that it combines.
- `createLocalCorpusSearchProvider` reads a corpus from memory and makes no network call. Its calls reserve zero.
- `InMemoryProviderAttemptLedger` loses its records at a restart.
- Update of 2026-11-28 (T019): `ProviderErrorCode` has four more codes: `provider_rejected`, `authentication_failed`, `rate_limited` and `provider_unavailable`. `ProviderError` has the member `retryAfterMs`. The retryable codes are `timeout`, `rate_limited` and `provider_unavailable`.
- Update of 2026-11-29 (T024): `createProviderCaller` also has `stream` for a call that streams its answer. The attempt stays `pending` until the consumer reads the last piece.

### Store on PostgreSQL

T013 made the schema, the migrations and the repositories of Deep Sprinter on PostgreSQL on 2026-11-28. The store is in `src/persistence`. The research note is [the note of T013 on the store](/notes/2026-11-28-t013-persistence.md).

- `bun run db:migrate` applies the migrations of `src/persistence/migrations`. Run it before the API and before each worker starts. The command is safe to repeat, and one run is one transaction. A change of the schema is a new file with a new number. The command stops with an error when a migration that the database applied has another checksum.
- `0001_initial_schema.sql` makes 15 tables and one sequence. `0002_absurd_0.5.1.sql` is a byte-for-byte copy of `spikes/absurd-coordinator/schema/absurd-0.5.1.sql`, with the SHA-256 `9119e6ae8cee54e3aca5d98bb3279bded79e44cc82d02fdff83bbc95d6c7d0dc`. After the migrations, `absurd.get_schema_version()` returns `0.5.1`, and `absurd.queues` is the only table of Absurd.
- Each table has `owner_id`. `PostgresStore.open(pool)` is the store of the system, and it reads each run. `store.forOwner(ownerId)` is the store of one owner. Each statement receives the owner as `$1`.
- Each writer of a run takes the lock of the run row first (`runs.lock`). The sequence of the events and the sequence of the completions are columns of the run row. So they have no gap, and a reader misses no event. Write the evidence and its public events in one `store.transaction`.
- An error of the store is a `PersistenceError` with a stable code: `not_found`, `conflict`, `too_large`, `invalid` or `unavailable`. Select the answer with the code, and not with the text of the message.
- The full text of a source is in the table `source_contents` only. One capture has at most 1,048,576 bytes. `refuseSecrets` in `src/persistence/guards.ts` stops a secret or a prompt before the store writes a limit, a configuration or the input of a task.
- `PostgresProviderAttemptLedger` has the operations and the records of `InMemoryProviderAttemptLedger`. An attempt that is `pending` after a restart of the process stays `pending` with its reservation. The budget counts that reservation and counts no charge for it.
- The work that remains for later tasks: the API and the coordinator put the store to use. The reconciliation of a charge that is uncertain is on T049.
- Update of 2026-11-29: the research service (T014) and the shared worker pools (T022) use the store. See the sections "Research service" and "Shared worker pools (T022)".

### Pre-Milestone-1 acceptance

The record of the round pre-m1 is [the acceptance record](docs/acceptance/pre-m1.md). Each of the six acceptance items of T007 passes on the committed evidence and on the checks of 2026-11-28. No item is relaxed. No check called a hosted provider.

Checks of 2026-11-28:

- A script computed the figures of the provider report again from the raw data. Its 36 assertions pass. The command `bun run eval/spikes/provider-throughput.ts report` wrote the committed report again, with no difference.
- The spike tests passed three times. Two runs had 13 tests: on a PostgreSQL 16 cluster and on a Compose database with PostgreSQL 17. One run had the 9 tests of `absurd-coordinator.test.ts`. Each committed result applied exactly once after each forced crash.
- The quickstart of `README.md` passed from a clean checkout with only Git, Docker with Compose and Bun. `bun run verify` passed five times, with 520 tests.

Changes that `spec.md` needed after the round. The record `docs/acceptance/pre-m1.md` lists them with evidence:

- §5.1 must require `reasoning_effort` on each call. Without the field, the model uses the effort `high` by default. Then 9 of 12 extraction answers stop at 1,536 tokens.
- §7.1 must state the capacity of one account next to the cap of 32 research model calls in flight. The limit of 150,000 tokens per minute permits about 134 extraction calls per minute.
- §12.2 must state the live Qwen prices of 2026-11-27 as the measured values. They are 1.98 times and 1.49 times the illustrative rates.
- §7.1 must require one Absurd event name for each wake generation. An event name holds one payload.
- §7.1 must state that only a continuation into a new task bounds the replay history. A state checkpoint does not bound it.
- §7.1 must require an epoch fence for a coordinator that lost its lease. `ctx.heartbeat()` does not check which worker holds the claim.
- §7.1 must state how a crash changes the attempts of a task. Each crash uses one attempt. The claim timeout sets the recovery time, and `fatalOnLeaseTimeout` stops the worker process by default.
- §7.1 must state that a transactional outbox is needed only for writes outside PostgreSQL. `bindToConnection` puts a task spawn in the application transaction.

No change relaxes a target, a budget or a release gate of `spec.md`.

Warning. The package `absurd-sdk` 0.5.1 says of itself: "this is an early experiment and should not be used in production."

Rule for the reading of a report. The reading of a report is hand-written text before the generated block. The `report` command keeps that text as it is. No command checks its numbers against the raw data. So check each number of a reading with a script before a result. On 2026-11-27, the summary of the T004 report gave the range of 13 of the 17 groups of Jev. T004 corrected the summary on 2026-11-28. The record is the [research note of T004 on that range](/notes/2026-11-28-t004-jev-latency-range.md).

Work for later tasks:

- Check that the eight changes above are in `spec.md`. Apply the changes that are missing. Done on 2026-11-28: T102 applied the eight changes as dated notes. A second result of T102 added a tenth note in section 16 on 2026-11-29.
- T034: the latency of Jev is 167 to 186 ms at p50. At p95 it is 180 to 250 ms. The range covers all 17 groups. T034 used that range on 2026-11-29.
- T056: one account of the provider permits about 134 extraction calls per minute.
- Milestone 3: the product coordinator needs three of these rules. They are the epoch fence, one event name for each wake generation and a bounded replay history.

Open questions:

- The upstream maintainer gave no written confirmation of the license. The decision of 2026-11-27 relies on the declaration in the upstream `README.md`.
- The workflow of GitHub Actions did not run. Its steps passed only in a local rehearsal. It ran on the line on 2026-11-29 and passed. See the dated bullet of 2026-11-29 in the section "Absurd coordinator spike".
- The spike does not cover shared queues, or more than two processes for one run. It does not cover a long run with many results, or the cancellation of a coordinator task.

### Spec notes of the Pre-Milestone-1 round

T102 applied the eight changes of the record `docs/acceptance/pre-m1.md` to `spec.md` on 2026-11-28. The changes are nine dated notes and new members in the sketch of section 6. A second result of T102 on 2026-11-29 added a tenth note in section 16. `spec.md` has ten dated notes now. The notes add lines only: no target, no budget and no release gate changed. The [research note of T102](/notes/2026-11-28-t102-spec-pre-m1-notes.md) has the sources and the checks.

- A note stands directly after the paragraph that it qualifies. Its label has the date of the measurement and the task that made it, for example `**Note 2026-11-27 (T004).**`.
- Three notes come from the hosted provider measurement (T004): one in section 5.1, one in section 7.1 and one in section 12.2. Each note names `eval/reports/pre-m1-provider-throughput.md`.
- Five notes come from the Absurd coordinator spike (T005), all in section 7.1. Each note names `spikes/absurd-coordinator/README.md` and the section "Absurd coordinator spike" above.
- One note comes from the evidence domain (T011) in section 6. The sketch of the dossier now lists `contradictionGroupIds`, `contradictionGroups` and `citations` as required members.
- One note comes from both measurements (T004 and T005) in section 16. It corrects the sentence that no integration was executed or benchmarked. It names the report and the README of the spike.
- A note that corrects a sentence keeps that sentence. It names the phrase that it corrects, for example `continuation/state checkpoints` in section 7.1.
- A note names each file that holds the facts that it states. Three facts of T005 are in this file and not in the README of the spike: `ctx.heartbeat()`, `maxAttempts` and `fatalOnLeaseTimeout`.
- The types in `src/research/evidence/types.ts` have the three members as optional on this date. The specification has them as required.

## 2026-11-29

### Research service

Built on 2026-11-29 (task T014). The [research note](/notes/2026-11-29-t014-research-service.md) has the sources, the commands and the open questions.

- `createResearchService({ store, configuration, identity?, cardLimit? })` in `src/service/research-service.ts` makes the service. `ResearchService` has the 10 use cases of a client: `getCapabilities`, `createRun`, `getRun`, `listRuns`, `listSources`, `listEvents`, `getReport`, `finalizeRun`, `cancelRun` and `deleteRun`. The first argument of each use case of a client that makes a run or names one is the identifier of the authenticated owner. `getCapabilities` takes no argument. `ResearchOperations` has the 7 operations of the coordinator and of the workers: `advanceRun`, `stopResearch`, `recordEvidence`, `setPlan`, `consolidateEvidence`, `freezeDossier` and `publishEvents`.
- The service has one outbound port: `RunStore` in `src/service/ports.ts`. `src/persistence/postgres/service-store.ts` and `InMemoryRunStore` in `src/service/memory-store.ts` implement it. `src/service` imports no adapter, because `src/persistence` imports the validation schemas of `src/service/validation`. Two tests in `tests/contracts.test.ts` check the imports of each file of `src/research` and of `src/service`.
- Each use case returns a value that passed `parseContract`, or a `ServiceError`. `code` of the error is stable and keeps the name of the reason of the domain. `path`, `minimum` and `issues` stay on the error. A run of another owner and a run that does not exist both give `not_found`.
- The request hash of an idempotency key is the SHA-256 of the effective request (`topic`, `depth`, `optimizeFor`, `harness`) in a canonical JSON form. Two requests with the same values in another form give the same run. The same key with another request gives `idempotency_conflict`.
- The finalize action stops the research of a run in research in one transaction. A run that is queued keeps the request, and its research stops with the reason `user_finalize` when it starts. A cancel appends `run.terminal` in the transaction that writes the status. After a terminal status, `publishEvents` refuses with `run_terminal`.
- The operations for the evidence read the ledger under the lock of the run, call one function of the evidence domain, and write the ledger with its card events in one transaction. The identifier of a batch is the key of the branch task. A second delivery of a task gives `duplicate` and changes nothing.
- `nextCursor` of the list is `null` on the last page, also when the page is full.
- A test that proves that a writer waits for the lock of a run starts the writer after the holder reports its lock. Two requests of the lock that start in the same tick reach the server in no fixed order. The plan check of the first result of T014 failed on that race, in the test "the lock of the port stops the writers of one run until the transaction releases it". The outcome depends on the history of the connections, so a test with that structure can pass many runs before it fails.
- A test that needs rows of a table in another physical order needs a page with room. `heap_update` of PostgreSQL keeps a new version of a row on its page only when the page has room for it. Without room, the new version goes to another page, and the old order stays. In the loops of the repair of T014, the test "cardsOf gives the cards of a run in the order of their rank, whatever the order of the rows and the plan" failed in 1 of 421 runs for that reason. A `truncate` of the table in a transaction that rolls back gives the test an empty page, and the rows of the other tests stay.
- The run snapshot returns the effective configuration (`topic`, `depth`, `optimizeFor`, `harness`) and the limits in force. The schema, the fixture and the test changed in the same result.

Item of 2026-12-01 (task T023, after the ninth review). The [research note](/notes/2026-12-01-t023-redelivery-and-assumptions.md) has the sources, the commands and the open questions.

- **T023 (2026-12-01): a module of the service loads no value from the barrel of the service.** The barrel loads the modules that it exports. A value that a module takes from the barrel makes a cycle of two modules, and the order of their evaluation decides whether the value exists. A module imports types from the barrel with `import type`. The paths of the errors of the service are in `errors.ts`, and the barrel exports them. The test "a module of the service loads no value from the barrel of the service" in `tests/service.test.ts` keeps the rule.

### V1 HTTP endpoints

Built on 2026-11-29 and 2026-11-30 (task T015). The nine operations of the runs in `src/api/openapi.json`, except the stream, run through `createApiHandler` and the research service. The web client was off. The tests use the service with in-memory adapters. The [research note](/notes/2026-11-29-t015-v1-http-endpoints.md) has the sources, the commands and the open questions.

Layout:

- `src/api/responses.ts` is between the router and the service. It has the public types, the functions that build a response from a result of the service, the cursor of the list, `jsonBody` and `problemOf`. The public schemas use the schemas of the contract for the shared objects.
- `src/api/routes.ts` has the nine handlers. Each one validates the request, calls the service with `principal.ownerId`, and validates the response with the schema of its public type.
- `src/api/schemas.ts` checks a create request in this order: media type (415), JSON syntax (400), body (400), `Idempotency-Key` (400), then `CreateRunInputSchema` (400 with `issues`).
- A handler that has no research service answers `501 not_implemented` after the checks of the request. `tests/api.openapi.test.ts` builds its handler in that way. Correction of 2026-11-30 (T016): a handler that has no research service answers `500 internal_error` after the checks of its request. No operation answers `501`.

Decisions:

1. The defaults of the request are `depth: quick` and `optimizeFor: balanced`. Fast is `quick` and Deep is `deep`. An omitted `harness` selects `campaign_pulses`, and the answer is `400 harness_unavailable`, because only `massively_parallel` runs here.
2. The public `status` of a run comes from the status of the lifecycle. `researching` is `running`. `synthesizing` and `verifying` are `finalizing`.
3. `phase` and `stats` of a run come from the snapshot of the run since T096 (2026-12-02). Before T096, the adapter read the pages of the events from the watermark of the snapshot, and it stopped when it had the last `run.phase` and the last `run.stats`. A run that ended has the phase `null`. An event above the watermark does not show. One read of a run makes no call of the events.
4. The cursor of the list is opaque. It is the base64url of the JSON of `{ createdAt, id }`. A text that does not decode gives `400 bad_request` at `cursor`.
5. A public event is `{ id, runId, createdAt, type, payload }`. `id` is the `seq` of the service.
6. One table in `problemOf` maps each of the 23 codes of an error of the service to one class of the document. An error that no class describes gives `500 internal_error`, and the response hides the cause.
7. The contract has six stop reasons. `low_expected_value` is a reason of a run and not of a dossier. The type `DossierStopReason` has the other five.
8. The create response is `202` with a relative `Location` and `Retry-After: 5`. The delete response is `204` without a body.

Evidence:

- `tests/api.http.test.ts` has 56 tests. The test over a socket sends the requests through `Bun.serve`.
- `tests/api.openapi.test.ts` has no change and passes. `tests/contracts.validation.test.ts` proves that the members of each public type are the members of the document.
- `bun run verify` passed in two rehearsals on the final files (1919 pass, 0 fail).
- The tip of the line moved during the session: Looper integrated T021 at 00:36 CET on 2026-11-30. Two rehearsals on the merged tree passed (1931 pass, 0 fail), and one failed on a test of the evaluation spike of T004. A rehearsal on the worktree alone does not prove the check after a new integration.
- The official schema of OpenAPI 3.1 reports no error for the changed document.
- 429 mutants: 364 detected, 48 survivors with a reason, 2 endless and 15 that change types only.

Four items of the section "V1 API contract" of 2026-11-27 needed a correction. The section has the dated correction of 2026-11-30 in each item. The line numbers below are those of `learnings.md` at the revision `656df58`:

1. Line 230 says that each other handler in `src/api/routes.ts` answers `501 not_implemented`. Since T015, nine handlers answer with the data of the service. They answer `501` only when the handler has no service. Correction of 2026-11-30 (T016): no handler answers `501` since T016. A handler that has no service answers `500 internal_error`.
2. The item for T015 in "Work for later tasks" (line 246) is complete. The phase and the stats come from the events, as the item asks. Update of 2026-12-02 (T096): the phase and the stats come from the snapshot of the run.
3. The item "After T015 and T025" (line 248) waits for T025 for four members: `usage`, `deadlineAt`, `timings` and `coverage`. Each run response has `limits` since T015. `GET /v1/capabilities` returns the capabilities of the service when the handler has a service. Update of 2026-12-02 (T096): the five members are in each run response, and the document requires them. `usage.uncertainCostUsd` states the reservations of the calls that stated no charge. The budget of the run counts it apart from the known charge and the reservations in flight.
4. The open question at line 256 is "No test compares the two": the Zod schemas of T008 and the document. Three tests in the block "published OpenAPI document" (lines 1181, 1192 and 1202) now compare the members of each public response type with the members of the document. The same tests prove that the shared objects of a public run are the schemas of the service. The other schemas of T008 are not the subject of these tests.

Work for later tasks:

- T016: `withService` in `src/api/routes.ts` makes nine operations answer `501` without a service. The removal of the class covers these nine paths and the stream. Done on 2026-11-30 (T016): without a service, the nine operations and the stream answer `500 internal_error`. No operation answers `501` since T016. The class and the function are gone from `src`.
- T025 and T096: a read of a run walks the events back to the last `run.phase`. T025 keeps `phase` and `stats` in the snapshot, and T096 removes the walk from the adapter. Done on 2026-12-02 (T096): the adapter reads `phase` and `stats` from the snapshot. `progressOf`, `PROGRESS_PAGE` and `NO_STATS` are gone from `src/api`. The endpoints of the events and the stream still read pages of events.
- T026: the entry of the API (`bun run dev:api`) passes no service to the handler. It must make the research service on `DATABASE_URL`.
- T004: the test "429, 5xx, a timeout and a rejected key are recorded, not thrown" of `eval/spikes/provider-throughput.test.ts` failed once in seven rehearsals of `bun run verify`. Its limit of 80 milliseconds and the order of two of its requests depend on the machine. Correction of 2026-11-30 (T004): the test no longer depends on the machine. The cause was the account of the false server, and not the order of the two requests. The server releases the reservation of a request in the same step in which it admits the request. After two answers the account held 2,898 tokens. A large request needs 2,904 tokens. The account refills at 0.6 tokens per millisecond. So the third request got HTTP 429 only when it arrived within 10 ms after the release of the second answer. The old test also gave a limit of 80 milliseconds to its client. Now the false server holds the reservation of the first request until the test ends the hold. Only the request that tests the timeout has a limit. Two other tests of the file also read the time of the machine, with a larger margin. The overload test needs less than about 300 ms between its two rounds to get a 429 answer. About 25 ms pass on this machine without load. One bound of the quota test allows 200 ms between the first poll of one trial and the first request of the next trial. The [research note](/notes/2026-11-30-t004-eval-spike-test-stable.md) has the probe and the comparison of the old test with the new test on a slow machine. It also has the measurements of the two other tests. Second correction of 2026-11-30 (T004): the two other tests no longer read the time of the machine. The false server takes the clock of its account as an option. The overload test gives it a clock that moves only when the phase sleeps. So the group finds an account without refill at each speed of the machine, and the recovery gets its refill from one wait. The quota test gives it a clock that does not move, so its account does not refill. Each value of the two tests is the same at the speed of the machine and at 1, 2, 5 and 20 ms per step. The overload group gives 42 answers with 200 and 22 with 429. The recovery reads 1,549 tokens, and then 11,978 tokens. The two tests have explicit limits of time, 60 s and 30 s. A machine at 20 ms per step needs about 24 s and 13 s for their steps, and the limit of 5 s of Bun ends them without these limits. The two limits cover a machine at 20 ms per step. At 50 ms per step, the two tests end by their limits. Three other tests of the file still use the clock of the machine for the refill of the account and for the sleep between two polls. With a limit of 120 s or more for each test, the first fails on an assertion at 20 ms per step, the second at 50 ms per step, and the third at 100 ms per step in the whole file. With the limit of 5 s of Bun, the second fails also at 20 ms per step. The [research note](/notes/2026-11-30-t004-eval-spike-test-clock.md) has the comparison of the old configuration with the new one, and the list of the tests of the file with their time at each speed. Third correction of 2026-11-30 (T004): the three other tests no longer read the time of the machine. `PhaseContext` has an optional clock `now`. `waitForQuota` and `quotaPhase` read the time through that clock, and the default is the clock of the machine. The false server takes an optional scheduler for the end of a hold. The default is the timer of the machine. The three tests give a clock that moves only when the test sleeps. The account of the server, the end of the hold and the phase read that clock. So each value of the three tests is the same at each speed. The probe covers 0, 2, 5, 10, 20, 50 and 100 ms per step. The wait reads 5 samples in 1,000 ms, and its limit of 300 ms stops it after 3 samples. For a reservation that stays, the phase reads 11 polls and 500 ms. After a refill, it reads 9 polls and 400 ms. The tests assert these exact values. The whole file passes at 2, 5, 20 and 50 ms per step with the limit of 5 s of Bun. Eleven tests of the file have an explicit limit of time. The limit of the overload test and of the quota test is now 90 s and 60 s. Each limit covers a machine at 50 ms per step with a margin of at least 1.4. The repair came from the lane of Codex as a verified patch. The worker of Looper applied the patch and corrected six points. It added one more limit and three groups of assertions. It wrote the doc comments of the two new options and one comment for all the limits. It corrected one count in a comment. The mutation check detects 14 of the 15 mutants. The last mutant changes the duration of a request that the quota phase records without a clock of the test. No assertion reads that duration, and the repair keeps the value of a live run. The [research note](/notes/2026-11-30-t004-eval-spike-test-controlled-clock.md) has the values at each speed, the time of each test and the mutation check.

#### Correction of 2026-11-30: a text that the store cannot keep, and the member `path`

The repair of T015 added this block on 2026-11-30. The seventh review found the two defects.

1. The HTTP adapter refuses a `topic` that has U+0000 or a lone surrogate. The answer is `400 bad_request` with `path "topic"` and the detail "topic must not contain U+0000 or a lone surrogate". The service and the store do not see the value. Before the repair, PostgreSQL refused the value with the code 22021 (`character_not_in_repertoire`), and the API answered `500 internal_error` with an error log. The adapters in the memory kept the value, so a test with them could not see the defect.
2. A cursor that has U+0000 or a lone surrogate in any string is a foreign cursor. The answer is `400 bad_request` with `path "cursor"`. The adapter checks the value after the decoding of the base64 text.
3. PostgreSQL writes U+FFFD in the place of a lone surrogate in a column of the type `text`. The type `jsonb` refuses a lone surrogate with the code 22P02 (`invalid_text_representation`) and the escape `\u0000` with the code 22P05 (`untranslatable_character`).
4. Bun 1.4.4 refuses a header value with U+0000 when the code makes a `Headers`, a `Request` or a call of `fetch`. The error is `TypeError: Header '<name>' has invalid value`. A raw request with that header gets `400 Bad Request` from the server of Bun, and the handler does not run. So the adapter does not check `Idempotency-Key` and `Last-Event-ID` for U+0000.
5. Each refusal of one value in `src/api/schemas.ts` has the member `path`: `topic`, `depth`, `optimizeFor`, `harness`, `harness.type`, `harness.<limit>`, an unknown member, `idempotencyKey`, `limit`, `after` and `lastEventId`. The member is absent when the error is about the whole body or the whole request. The document has no member for a header, so `path` has the name of the parameter without hyphens, in camel case. The description of `path` in `src/api/openapi.json` states this.
6. A correction of the first item of "Evidence" in this section: `tests/api.http.test.ts` has 63 tests since this repair. Four of them are in the block "a string of a client that PostgreSQL cannot keep", and they need PostgreSQL. The helper of the tests starts a throwaway cluster, or it makes a private database on the server of `TEST_DATABASE_URL`. `tests/api.openapi.test.ts` has 40 tests. Update of 2026-12-01 (T089): the tests of T016 came after that repair. On the tree of 2026-12-01, `tests/api.http.test.ts` has 64 tests, and `tests/api.openapi.test.ts` has 44. Update of 2026-12-02 (T096): `tests/api.http.test.ts` has 66 tests, and `tests/api.listen.test.ts` has 33 tests.
7. The workers have the same defect on the path of the evidence. `recordEvidence` fails with `internal_error` when a capture, a passage or a candidate has U+0000. The task T022 has the finding (key `capture-with-nul-fails-evidence-batch`). Update of 2026-11-30 (T022): the defect of the workers on the path of the evidence is repaired by T022 on that day. The writes that stay out of that repair are in the note `/notes/2026-11-30-t022-evidence-batch-unstorable-text.md`. They are: the records of a task through a direct call, the error of an attempt of a provider, the payloads of `publishEvents`, the topic of a run and the reason of a run.

### V1 event stream

Dates: 2026-11-30. Source: task T016. The record is in `/notes/2026-11-30-t016-sse-stream.md`.

- `GET /v1/research-runs/:id/stream` answers `text/event-stream` (Server-Sent Events, SSE). Each event is one frame: a line `id:` with the `seq` of the event and a line `data:` with the event as JSON. The stream has no line `event:`. The comment `: heartbeat` is a heartbeat.
- The response has `Cache-Control: no-cache` and `X-Accel-Buffering: no`. The second header is the switch of nginx against the buffer of a proxy.
- The client reads the snapshot of the run first. `eventWatermark` of the snapshot is the cursor. The client subscribes with `?after=<watermark>` or with the header `Last-Event-ID`. The query parameter `after` wins. An empty `after` means 0.
- The replay gives each persisted event after the cursor, in the order of `id`, up to the watermark of the log at the opening of the stream. A page has at most 100 events.
- The live part reads the store in each poll. The times are in `STREAM_TIMING` in `src/api/stream.ts`: `pollMs` 50, `batchMs` 100, `heartbeatMs` 5,000. An event comes at the client 100 to 150 milliseconds after its publication. Measured on 2026-11-30: 100.8 to 151.8 ms, with a median of 102.9 ms (20 events).
- A write of the live part has the last `run.stats` of its window only. Each chunk of `report.delta` goes out as the writer made it. The `offset` of a chunk counts Unicode code points.
- The heartbeat comes after 5 seconds without a write. `Bun.serve` has an idle timeout of 10 seconds by default, and each write starts its time again.
- The stream closes after `run.terminal`. It also closes when the store fails after a write (one line on the error output: `Event stream ended by an error`) and when a client deletes the run. The client reads the snapshot again and connects again from its last `id`.
- A closed connection stops the stream. The run does not depend on the stream.
- Cost: one stream without an event makes about 19 calls of `listEvents` each second (measured: 95 calls in 5.0 seconds). Each call reads the run and a page of the events.
- Without a research service, the stream and the nine other operations of a run answer `500 internal_error` after the checks of the request. No operation answers `501 not_implemented` since T016.
- The key of the API comes from the header `Authorization` only. A key in the query string or in a cookie gives `401`.
- Limits in the document: `topic` has at most 4,000 code points, `Idempotency-Key` at most 255, the id of a run at most 128, and `after` at most 9007199254740991.

Facts of Bun 1.4.4 (the probes of T016):

- The server sends the headers of a response with the first write of a `ReadableStream`.
- The server pulls one write ahead of the client. It stops after about 4 MiB that the client did not take.
- A `pull()` that returns without a write is called one time only.
- `controller.close()` ends the response without an error on the wire. `controller.error()` resets the socket of the client and prints the error on the error output.
- The end of a request cancels the body and aborts the signal of the request.

Work for later tasks: T026 proves the stream through the entry of the API. T027 follows the contract in the web client. T024 holds back a high surrogate at the end of a piece of the model. T056 measures the cost of the polls.

## 2026-12-01

### Research coordinator loop (T023)

Built on 2026-11-30 (task T023). The [research note](/notes/2026-11-30-t023-research-coordinator-loop.md) has the sources, the commands and the open questions.

- **T023 (2026-11-30): the research loop of the coordinator makes no call to a provider in a round.** A round runs in one transaction that holds the row of the run. The jobs of the workers call the providers. The loop keeps no state between two rounds: it reads the run, the ledger and the records of the tasks in each round.
- **T023 (2026-11-30): the branch job records the evidence of a query when that query ends.** The batch of a query has the sources and the passages of the query and no candidate claim. The candidate claims come in the batch of the task, after the extraction.
- **T023 (2026-11-30): the rule of the store applies to each text that a job writes.** The input, the result and the error of a task record, the error of an attempt of a provider, and the payload of an event. The service refuses a value of a task record with `invalid_request` and its location. A job passes the rule before it publishes an event.
- **T023 (2026-11-30): the end of a run has a reason for a user.** `TERMINAL_REASONS` in `src/worker/research-loop.ts` has the four texts. The reason of `run.terminal` names no queue, no task key and no code. The record of the task and the ledger of the attempts keep that data.

Repaired on 2026-12-01 (task T023, after the ninth review). The [research note](/notes/2026-12-01-t023-redelivery-and-assumptions.md) has the sources, the commands and the open questions.

- **T023 (2026-12-01): each version of a draft has one text, and the service gives the version.** `startReportDraft` gives a new draft its version under the lock of the run, and it publishes `report.started` in the same transaction. The version is the largest of three numbers: the minimum that the record of the task names, the number after the last version that started, and the number after the last stored draft. The writer names that version before its first chunk. `writeFallbackReport` uses the same rule.
- **T023 (2026-12-01): the rules for two deliveries of one record of the synthesis.** A queue can deliver one record two times, for example after a crash of a worker. The late delivery: another delivery of the record stored its draft, or the record ended. The service refuses the start with `conflict` and the path `late_delivery`. The job gives the result of the stored report and makes no call to the writer. When the run has no stored report, the refusal is the outcome of the record. The superseded delivery: a newer delivery started the next version while the first one still streams. `publishEvents` refuses its chunks, and `storeWriterReport` refuses its report (`conflict`, path `draft_superseded`). The job adapter ends that delivery as one that lost its claim, and it writes no outcome. After `report.started` of a version, the stream has no chunk of a version before it.
- **T023 (2026-12-01): a test of a redelivery waits for the state `running`.** The second handler calls `startTask` on the record that the first handler is starting. Two handlers that call `startTask` on an `intended` record at the same time make one of them fail. So the test waits until the record is `running`, with a limit of 5 seconds, before it starts the second handler.
- **T023 (2026-12-01): `run.stats.findings` is the count of the finding cards in each phase.** The round that waits for the plan publishes the count of the finding cards of the ledger. Before that, it published 0 after the first cards.
- **T023 (2026-12-01): `PLAN_CAPS.assumptions` is 3.** The prompt of T018 names no count for the assumptions. Three is the most that the hosted model stated in the 8 live calls of T018 on 2026-12-01. Each assumption takes one card from the limit of the cards of the claims. The coordinator keeps the assumptions that the store can keep, in their order, and it cuts the count to 3.

### Web research client

Built on 2026-12-01 (task T027). The [research note](/notes/2026-12-01-t027-web-research-client.md) has the sources, the commands and the open questions.

- The client is in `web/lib`: `research-client.ts` makes the requests, `research-stream.ts` reads the stream, and `research-state.ts` is the reducer. The commands of the tests are `bun run --cwd web test` and `bun run --cwd web typecheck`.
- The report on screen is always the artifact of `GET /v1/research-runs/:id/report` and never the text of the draft.
- A draft is the set of the chunks of one version. The `offset` of a chunk counts Unicode code points from the start of the draft, and `text` is the new text only.
- A page that loads reads the snapshot. It reads the first event only for a run in research (status `queued` or `running`). It reads the event log up to the `eventWatermark` of the snapshot for a run that writes its report or that ended (status `finalizing` or an ended status). Then it opens the stream with `after=<eventWatermark>`. A page of a run that ended makes one request for each 100 events of the run.
- After a connection that ends without `run.terminal`, the client connects again with the header `Last-Event-ID`.
- No event after `run.started` gives the public status or the reason why the research stopped. A page that follows a run from its start has `status: 'running'` and `stopReason: null` until the end.

### Research view and card grid (T028)

Built on 2026-12-01 (task T028). The [research note](/notes/2026-12-01-t028-research-view-card-grid.md) has the sources, the commands and the open questions.

- `web/app/page.tsx` renders `ResearchScreen` (`web/components/research/research-screen.tsx`): a field for the question, the selector Fast or Deep, the selector **Report writer** and the action **Start research**. The option **SOTA** is there only when `/v1/capabilities` has `sotaAvailable: true` and `sota` in `writerModes`. The other option shows `defaultWriterLabel`, which is the configured research model. A submission keeps the question in the field, sets the field read only, and opens the view before the answer of the API.
- `ResearchProgress` (`research-progress.tsx`) shows the line of status, the elapsed time, the active branches and the distinct sources examined. Each value comes from an event: `run.started` gives the start time, `run.phase` gives the phase, `run.stats` gives the two counts, and `run.terminal` gives the end. The view has no simulated counter and no percentage. The clock stops when the run ends.
- `Findings` (`findings.tsx`) shows at most `VISIBLE_FINDING_LIMIT` cards, which is 10, in the order of the service. A refuted card does not show. The status `open` gives the mark **Preliminary**, and `contested` gives **Disputed**. An invalid metric, comparison, chart or table gives a plain finding (`web/lib/render-catalog.ts`). An unknown kind of visual, or a title or a summary that is not text, gives no card. The limits of the catalog are those of `CONTRACT_LIMITS` in `src/service/validation/limits.ts`.
- A source is a link only when its address starts with `http://` or `https://`, has at most 2048 characters, has no backslash, no character of control, of format or of space, and no user name or password. The link opens a new tab with `rel="noreferrer"`. React writes each text of a source as text. The page has no function that writes HTML.
- The proxy is `web/app/api/v1/[...path]/route.ts`. It serves GET on `/api/v1/capabilities`, on `/api/v1/research-runs/:id` and on its children `stream`, `events` and `report`, and POST on `/api/v1/research-runs`. It adds the key `DEEP_SPRINTER_API_KEY` in the header `Authorization`, so the browser never gets the key. It accepts the Host `localhost`, `[::1]` and an address of IPv4 that starts with `127.`, and the names in `DEEP_SPRINTER_WEB_HOSTS`. It sends the requests to `DEEP_SPRINTER_API_URL`, which is `http://127.0.0.1:3001` by default. A POST with a header `Origin` from another origin gives 403.
- The key of idempotency comes from `newIdempotencyKey()` in `web/lib/research-client.ts`. `crypto.randomUUID` is not on a page that is not a secure context.
- `web/next-env.d.ts` is not in Git: `web/.gitignore` ignores it. Next.js generates the file at each `next dev`, `next build` and `next typegen`. The type check of `web` needs no generated file.
- Browser check of 2026-12-01 (the acceptance of T028 asks for it). The built client and an API of fixture ran in real processes, and agent-browser 0.31.1 drove Chromium. Three phases gave 42 pass and 0 fail each: `browser-sota1` (the page at `http://127.0.0.1`, Deep and SOTA), `browser-sota0` (no SOTA in the capabilities) and `browser-insecure` (the page at `http://research.example.org`, which is not a secure context). The check proves that the view opens 0.05 seconds after the click with the question in the field; that the line of status follows the events; that the counts equal the last `run.stats`; that the elapsed time counts from `run.started` (the largest difference is 1.11 seconds in 31 readings) and stops at the end; that the page has no progress bar; that the grid shows 10 of 12 cards with the six kinds; that the marks are on the correct cards; that a text with markup is text; that the 15 links open a new tab; that the grid has 3 columns at 1280 pixels and 1 column at 360 pixels; that each request goes to the origin of the page; that the page sends no header `Authorization`; and that the API receives one POST with the key. The record is in `evidence/browser/` of the session `work-00-session-e3ced1743265b562` of `task-b438117ce30b093d`. The script is `scripts/run-check.py` there. Run `bun run --cwd web build` before a new run.
- The commands of the tests are `bun run --cwd web test` (149 tests in 9 files) and `bun run --cwd web typecheck`. In a test of a component with Bun 1.4.4 and happy-dom 21.0.4, assert on a boolean, a number or a count. An assertion that receives an element of happy-dom and fails prints the complete graph of the element (423,275 lines for one element), and can make the runner crash. Read the elapsed time of the view with a `waitFor`, because the clock is read in an effect.
- Work for later tasks: T029 builds the report view and the action to cancel a run (done on 2026-12-03). T070 adds the history list and the download, and T120 adds the control to stop and finalize. The page has no authentication of the user (T055). The worker of T029 applies `lane/t029-rebased-on-t028.patch` from the evidence of T028, because the documented command of the lane fails on three files of the tree of T028.

### Evaluation harness

Built on 2026-12-01 (task T030). The [research note](/notes/2026-12-01-t030-evaluation-harness.md) has the sources, the commands and the open parts.

- The evaluation harness is independent code in `eval/`. It follows the behavior descriptions in section 7 of `docs/upstream-inventory.md`, and it imports no upstream code. The upstream verdict files, reports, usage sidecars and `modegolden` tasks stay out of this repository.
- Report generation and grading are separate stages. `bun --no-env-file run eval/modegolden/generate.ts OUTPUT_DIR` replays the four cases through the worker of the product in the fixture mode. `python3 -B -m eval.harness score-modegolden` grades the saved reports, and it makes no model call.
- `bun run modegolden` replays the four cases two times. It exits 0 when the two replays are identical and their scores equal `eval/modegolden/expected-scores.json`. It exits 1 on a difference, and 2 when the output directory holds an unknown entry. CI runs this command and the tests of the harness in Python.
- The fixture set `eval/modegolden/fixtures.json` has the shape of `FixtureSetSchema` and new content. It has a case of each kind (`answerable`, `ambiguous`, `insufficient_evidence`) and one case for each intent of spec.md section 4.2. Each replay makes zero paid calls. It stops with an error when a run has a paid call, no attempt, or an attempt that is still pending.
- Four rules keep the replays identical. Each search that finds a document puts the cited documents first. A required question without an answer belongs to a branch whose searches find nothing. No search of a case finds a document of another case. The quote of each claim occurs in the snippet.
- The replay, the coordinator and the adapters read one clock. `FIXTURE_TIME_MS` (2026-11-27T12:00:00.000Z) is the default, and `--now EPOCH_MS` gives another clock. Two services of the coordinator in `src/worker/coordinator.ts` receive no clock, so `generate.ts` gives `new Date()` without an argument the time of the replay with a proxy of `Date`.
- `eval/manifests/development-v1.json` pins the 12 development tasks: eight of DRACO at rows 0, 1, 2, 3, 4, 16, 17 and 38, and four of ResearchRubrics at rows 3, 4, 14 and 30. It states the publisher, the revision, the file and the SHA-256 digest of each dataset.
- `eval/manifests/held-out-v1.json` pins the 20 held-out tasks: 12 of DRACO in all ten domains and 8 of ResearchRubrics in 8 domains. The selection was made on 2026-12-01, before the first development baseline. Its rule reads identifiers and domain names only.
- `python3 -B -m eval.harness fetch-datasets` downloads each pinned file at its pinned revision into a cache outside the repository. It checks the digest of the data before it stores the file.
- The scorer gives the same four totals as section 7.4 of the inventory for the stored verdicts. For the 12 development tasks, the 20 cells of section 7.5 are equal. The four means of that section are means of the cells rounded to four digits (0.6759 and 0.6158 for two of them). The means of the exact scores are 0.6760 and 0.6159.

## 2026-12-02

### Headless workflow and module boundaries (T026)

Built on 2026-12-02 (task T026). The [research note](/notes/2026-12-02-t026-headless-workflow-and-module-boundaries.md) has the sources, the commands and the open parts.

- `bun run test:integration` is the integration command. It runs the four files of `tests/integration`: the headless workflow, the event stream through the entry of the API, the scheduling of the coordinator in the process of the API, and the install of production. The tests start the documented entries, `bun run dev:api` and `bun run dev:worker`, as processes on a private database, with `PROVIDER_MODE=fixture` and no web client. `bun run test` and CI run them too.
- `startApi` in `src/api/index.ts` is the composition root of the HTTP adapter. It reads the configuration of the deployment with `deploymentConfiguration` in `src/api/configuration.ts`, it needs `DATABASE_URL` and each migration, and its store has the queue of the coordinator as its signal queue. Without `DATABASE_URL`, the API does not start, and its message names the variable. When the database lacks a migration, its message asks for `bun run db:migrate`.
- `GET /v1/capabilities` of a running API comes from `service.getCapabilities()`. A value of a limit variable that is not valid stops the start, and the message names the variable. An empty variable is the same as a variable that is not set. With `.env.example` as `.env`, the deployment has no frontier writer: `writerModes` is `["default"]` and `sotaAvailable` is `false`.
- The API process puts the first task of the coordinator of a new run in the queue, so the research starts with no pass of the reconciler. `tests/integration/timing.test.ts` proves that the research starts in under a second and that a request to finalize freezes the dossier in under a second while a call of a provider is in flight.
- `bun run dev:worker` reads `PROVIDER_MODE`. The live mode needs `CEREBRAS_API_KEY` and `PARALLEL_API_KEY`, and the fixture mode needs no key. Bun loads the `.env` file of its working directory, and a variable of the command line has priority over that file. The start-up log line of the worker comes after the first pass of the reconciler, so a stop with SIGTERM after that line ends the worker with the status 0.
- A client sends the key of the API in `Authorization: Bearer <key>`. The key in the query string gives `401`. The web client reads no variable from the `.env` file of the root directory: set `DEEP_SPRINTER_API_URL` and `DEEP_SPRINTER_API_KEY` on the command line of `bun run --cwd web dev`.
- `packageManager` in `package.json` is `bun@1.4.4`. `oven-sh/setup-bun@v2` reads it with `bun-version-file: package.json`. Bun itself does not read `packageManager`. CI uses `actions/checkout@v5`, the first major version that runs on Node.js 24.
- `absurd-sdk` and `pg` are in `dependencies`. `scripts/production-install.sh` makes an install of production in a clean copy, and then it runs the migration, the worker in the fixture mode and the API. A test in `tests/contracts.test.ts` fails when a module under `src` imports a package as a value that `dependencies` does not list.
- `bun run verify` runs the two checks of the evaluation after the tests, with the private server in `TEST_DATABASE_URL`. When a step fails and the server is Compose, it keeps the log of the PostgreSQL container. The log is in `LOOPER_ARTIFACT_DIR` when a run of Looper sets that directory, and in `ds-verify-postgres-log.<pid>` under `${TMPDIR:-/tmp}` otherwise.
- The four domain test files `tests/runs.test.ts`, `tests/evidence.test.ts`, `tests/reports.test.ts` and `tests/service.test.ts` need no PostgreSQL binary and no key of a provider. They passed in a copy of the tree with `/usr/lib/postgresql` hidden by `bwrap`.
- Bun keeps `exitCode` at `null` when a signal ends a process. A test reads the status from the promise `exited`. A subshell that starts a process in the background must `exec` that process, or `$!` is the number of the subshell.
- `bun run test` also runs the tests of the web client. Its summary has two parts, one for each package.

### Budget data of a run in the responses of `/v1` (T096)

Built on 2026-12-02 (task T096). The [research note](/notes/2026-12-02-t096-run-budget-members-in-v1-responses.md) has the sources, the commands and the open parts.

- `ResearchRun` requires 18 members. `usage`, `deadlineAt`, `limits`, `timings` and `coverage` are required since T096, and no member is optional. Create, get, list and cancel build the run with `publicRun(snapshot)` in `src/api/responses.ts`. The function copies each member of the snapshot and calculates nothing.
- `phase` and `stats` come from the snapshot. The view of PostgreSQL gives the last `run.phase` at or below the watermark, also after the run ended, so `publicRun` returns `null` for the phase of a run with a terminal status. One read of a run makes one call of the service (`getRun`) and no call of `listEvents`. Before T096, a read also read one page of up to 100 events before the watermark.
- `RunTimingsSchema`, `RunCoverageSchema` and `RunUsageSchema` are exported from `src/service/validation/schemas.ts`, and `ResearchRunSchema` uses them. A test in `tests/contracts.validation.test.ts` proves that these three public schemas are the schemas of the service.
- `RunUsage` has the required member `uncertainCostUsd`: the sum of the reservations, in USD, of the attempts that reached a provider and stated no charge. `runUsageOf` in `src/persistence/run-usage.ts` makes it from `uncertainCostMicroUsd`, and `EMPTY_USAGE` in `src/service/snapshot.ts` states it. `fits` in `src/persistence/postgres/run-budget.ts` counts the same four sums against `maxCostUsd`: reported, estimated, uncertain and pending. So the public `usage` states each sum that the budget of the run counts.
- `estimatedCostUsd` is the sum of `reportedCostUsd` and the charges that are only estimated. `uncertainCostUsd` and `pendingReservationCostUsd` are not parts of that sum.
- The entry of the API refuses a limit variable with text that is not a number. `RESEARCH_FAST_MAX_COST_USD=abc` and `RESEARCH_DEEP_WALL_CLOCK_MS=abc` stop the start, and the message names the variable. An empty variable is the same as a variable that is not set. `RESEARCH_MODEL` follows the rule of a label of a writer: `abc` is valid, and a text with no visible character stops the start. Nine cases in `tests/api.listen.test.ts` prove this through the entry on a private database with migrations: the refusal of text that is not a number, the default for an empty value, and the value of a valid number that replaces the limit of the preset (`RESEARCH_FAST_MAX_COST_USD=0.5` and `RESEARCH_DEEP_WALL_CLOCK_MS=130000`). They also pass on the source of `c6d0dc7`, because T026 put that validation and that configuration in the entry. So they are proofs of the acceptance of T096, and no test of T096 turns green there.
- `tests/integration/headless.test.ts` had the assertion `expect(created.body.deadlineAt).not.toBe(null)` since T026. It passed only because the create response had no member `deadlineAt`. The document states `deadlineAt` as `null` before the run starts, and a test of T025 in `tests/service.test.ts` proves it. The assertion now states `['queued', null]` for the created run, and the date of the end of the time limit after the run ended.
- A red run put the changed test files of T096 on the source of `c6d0dc7`. 12 tests failed, and `tests/contracts.validation.test.ts` did not load. The cases of the entry passed there: seven in that run, and the nine together in a second run on the same source.
- The gate of T032 opens on the tree of T096. `t032-gate-probe.sh` of T032 read 11 answers of a run in the fixture mode through `eval/bench/service.ts`. Each answer has the same 18 members, and each states `usage` and `timings`, so `gate.open` is `true`. Its rehearsal of the 12 tasks of the manifest in the fixture mode wrote 12 sidecars with `timings`, `coverage` and `usage`, and it states 0.029297 USD known and 0 USD not known. The probe makes no paid call. T032 still has to run it on the base of its own work tree.
- A mutation check changed 18 places of the candidate in a scratch copy. The files `tests/api.http.test.ts`, `tests/contracts.validation.test.ts`, `tests/api.openapi.test.ts` and `tests/service.test.ts` ran on each mutant, and each mutant made at least one test fail. `mutation-check.json` in the evidence of T096 has the result.
- The evaluation harness reads the three sums. `charge_of` in `eval/harness/runner.py` gives `estimatedCostUsd` as the known charge. It gives `pendingReservationCostUsd` and `uncertainCostUsd` as the charge that is not known. In the fixture mode, the three runs of the batch of `tests/test_bench_service.py` charge 0.004336, 0.003237 and 0.002138 USD, with no reservation and no uncertain charge.
- The patch of the lane of Codex did not apply on `c6d0dc7`: `git apply --check` refused 18 files, and a three-way application stopped on three files that T026 changed (`src/api/configuration.ts`, `src/api/index.ts` and `tests/coordinator.test.ts`). The worker of Looper wrote the change by hand, with the patch as an input.

## 2026-12-03

### Judge of the benchmark and cache of the verdicts (T043)

Built on 2026-12-02 and 2026-12-03 (task T043). The [research note](/notes/2026-12-03-t043-judge-pilot.md) has the sources, the commands and the open parts. `eval/reports/m2-judge-pilot.md` states the measurements.

- The judge of the two benchmarks is Jev 1.14 of TypeSafe: `jev-1.14` in `eval/judges.json`. It is the routine judge and the cross-family judge. A pilot graded the same 36 stored reports (1,071 criteria) with four judges. Jev 1.14 has the highest mean agreement with the four paper judges (0.8465), the lowest cost (0.2189 USD) and the shortest time (1.3 minutes). `gpt-5-nano` costs 0.2320 USD for a mean agreement of 0.7351. `gpt-5.4-nano` costs 0.9626 USD for 0.7936. `gpt-5-mini` costs 1.2968 USD for 0.7779, and it takes 29.9 minutes.
- `eval/judges.json` pins the judge: its provider, its model, its endpoint, its settings and the SHA-256 digest of each file of its prompts. The file also pins the version of the scoring, `scoring-1`. `judge_sha256` is the digest of the configuration. Each record of a batch and each verdict record states it. The prices, the count of the attempts and the limit of the request are apart from the digest, because they change no verdict.
- A verdict record is good for three things: the digest of the content of the report, the digest of the version of the rubric and `judge_sha256`. The last record of a criterion is its verdict. A second grading of the 168 reports of the stored baseline made no call.
- A response of the judge that does not parse is an error after three attempts. It is never a verdict `met=false`. One call of `gpt-5.4-nano` on 1,071 criteria gave no verdict in three attempts. Its task stayed `incomplete` with the reason `error`, and a second grading gave the verdict. The stored verdicts of the upstream harness have ten parse failures that count as criteria that are not met: nine in the set of GLM 5.1 and one in the set of Gemini 2.5 Pro.
- **The regrade of the stored baseline is within the tolerance for one of the four recorded scores.** The tolerance is 0.03. Jev 1.14 gives 0.4471 on the 68 ResearchRubrics tasks, against 0.4275 recorded by GLM 5.1 (+0.0196). The three other differences are −0.1481 on 100 DRACO tasks against Claude Haiku 4.5 (0.5458 against 0.6939), +0.0622 on 10 DRACO tasks against Gemini 3.1 Pro Preview (0.5336 against 0.4714) and −0.1181 on 30 ResearchRubrics tasks against Gemini 2.5 Pro (0.4888 against 0.6069).
- **The cause of the three differences is that the paper judges disagree among themselves.** On the same reports, Claude Haiku 4.5 scores 0.6867 where Gemini 3.1 Pro Preview scores 0.4714 (DRACO, 10 tasks): a difference of 0.2153, with an agreement of 0.7102 and a kappa of 0.4448. Gemini 2.5 Pro scores 0.6069 where GLM 5.1 scores 0.4764 (ResearchRubrics, 30 tasks): a difference of 0.1305, with an agreement of 0.8429 and a kappa of 0.6898. The score of Jev 1.14 is between the two paper judges in each benchmark. It states fewer criteria as met than Claude Haiku 4.5 (1,996 against 2,523 of 3,934) and more than Gemini 3.1 Pro Preview (192 against 156 of 383).
- No threshold of Jev 1.14 gives the four recorded scores within 0.03. At 0.1, it matches Claude Haiku 4.5 (−0.0140) and Gemini 2.5 Pro (+0.0163), but not Gemini 3.1 Pro Preview (+0.1679) and GLM 5.1 (+0.1796). At 0.7, it matches Gemini 3.1 Pro Preview (+0.0131) and GLM 5.1 (−0.0297), but not Claude Haiku 4.5 (−0.2217) and Gemini 2.5 Pro (−0.1761). The verdict records hold the probability of each criterion, so the table of the thresholds needed no call. The setting stays at 0.5.
- A comparison that uses Jev 1.14 must use its scores of the stored baseline as the baseline. The recorded scores of the paper judges stay as a reference. The human check of T045 decides which calibration is correct.
- Jev 1.14 is not deterministic. Two gradings of the same 36 reports gave the same verdict on 1,057 of 1,071 criteria (98.69%). The 14 changes are all within 0.11 of the threshold: the probability of the first batch is from 0.39 to 0.53. On the 12 development tasks, the largest change of the score of a task is 0.0324. A difference below about 0.03 on one task is within the noise of the judge. The cache of the verdicts keeps the first verdict of a report.
- The adapter `chat` counts each byte of the request as one token, so the estimate of a call stays above its cost. The limit of the request was 64,000. It refused the longest report (67,576 bytes, about 16,300 tokens) before any request. The limit is 256,000 for the three judges of OpenAI.
- `judge --batch` grades again the reports of a batch in its directory. A judge is the same when its name and its `judge_sha256` are the same. A price or a limit of the request that changed makes no new judge: the verdicts stay, the spend of each task stays, and the record of the batch makes no history. Before that rule, a change of the limit moved the spend of 35 tasks into the history and set it to zero in their results.
- `report` compares two results of `score`. It refuses a judge of the family of the SOTA writer. `--allow-same-family` compares, and the result states that the comparison is not of another family. With the real configuration, `jev-1.14` passes the check for a writer `gpt-5.2` and for a writer `claude-opus-5-5`. The three judges of OpenAI do not pass for a writer of GPT.
- The length control of `report` states the range of the ratio of the lengths. The change at equal length is an extrapolation when no report has about the length of its baseline. The lines state it. In a stand-in with reports of half the length, the line of ResearchRubrics gave +0.3692 at equal length for a measured change of −0.2111.
- The routine use of the judge waits for the human check of T045. Without `--pilot`, each command that names a judge stops: "The judge jev-1.14 waits for the human check of T045."
- `bun run verify` passes on a copy of the tree in 393 seconds: 2,724 tests of Bun and 0 fail, then the tests of Python and the check of `modegolden`. `python3 -B -m unittest discover -s eval/tests` gives 239 tests and 0 failures in the work tree and in a copy of the tree without Git.
- A test that makes a batch must state the build of the batch (`build="test-build"` for the functions of Python, `--build test-build` for the commands). The copy of `bun run verify` has no `.git`, so the harness cannot read the build of the tree there. The first run failed on 16 tests of `eval/tests/test_results.py` for that reason: the suite passed in the work tree only. A pass of the suite in the work tree does not prove a pass in the copy. Run `bun run verify` before the end of a task that adds a test.

### Report view and check of the web client end to end (T029)

Built on 2026-12-03 (task T029). The [research note](/notes/2026-12-03-t029-report-view-and-web-client-check.md) has the sources, the commands and the open questions.

- `ReportPanel` (`web/components/research/report-panel.tsx`) shows the draft or the report of the run in the region "Report content". A draft has the heading "Report draft", the note "Draft · Not verified" and no button of copy. A report has the heading "Research report" and the button **Copy Markdown**. The note "Verified with revisions" needs a `verificationStatus` `verified` on the artifact and `revised: true` on `report.completed`. The public document of the report has no member `revised`.
- `ResearchProgress` (`research-progress.tsx`) reads the artifact as the report only when the phase is `report` and its verification is `verified` or `partial`. It shows the draft of the state in a live run and in a cancelled run, and no draft in a failed run. A draft and at least one finding make two columns (`.research-results.has-sidebar`): the draft is at the left and at most three finding cards are at the right. The report replaces the draft in the same element. That region has `overflow-anchor: none`, so its scroll position stays.
- A `partial` run shows "Coverage is limited. This report covers only part of the research question." A report with a limited verification shows "Verification is limited. Some claims or coverage could not be fully checked." Each caveat has the role `status`.
- `report-markdown.tsx` makes React elements only. Raw HTML is text, and an image is its address. A link is an element `a` only when its address is a `url` or a `canonicalUrl` of `GET /v1/research-runs/:id/sources`. Each other link is the text "label (address)". The page shows a link `javascript:` and raw HTML as text, in a draft and in a stored report.
- The proxy passes GET and HEAD on `sources`, POST on `actions/cancel` and the header `Last-Event-ID`. HEAD answers the status and the headers of GET with no body. A method that a route refuses gives 405 with `Allow` and a problem document.
- After three failed reads in a row, the stream client reports `available: false` with the time of the first failure (`UNAVAILABLE_AFTER` in `web/lib/research-stream.ts`). An answer ends the row. The view then shows "Research updates unavailable" and the alert "Could not reach the research API. This page tries again. The elapsed time stopped at the last update." The elapsed time stops at the last answer, and the client connects again with `Last-Event-ID` when the API answers.
- `bun run dev` starts the API, a worker in the fixture mode and the web client with `scripts/dev.sh`. `bun run dev:api-worker` starts no web client. Each server takes a free port of the loopback interface, and the command prints the two addresses. The section "Start the three processes with one command" in `README.md` documents the two commands.
- **In the fixture mode, the worker writes no draft.** `providers.writers` is null, so `synthesizeJob` writes the fallback report with no event `report.delta` (`src/worker/jobs.ts`, lines 612 to 630). A browser check of a streaming draft needs a writer that streams, or an API in memory that publishes the chunks itself.
- **The public status of a run in synthesis or in verification is `finalizing`** (`STATUS_OF_LIFECYCLE` in `src/api/responses.ts`). A page that loads during a draft reads the whole log of the run up to the watermark of the snapshot, so the draft restores exactly.
- **The store keeps the first version of a report.** `saveReport` changes no stored version (`src/service/memory-store.ts`, line 325, and `on conflict ... do nothing` in `src/persistence/postgres/artifacts.ts`). A new text of a report needs a new version. A new text of a draft replaces the stored draft of the same version.
- **A cancel waits for the lock of the row of the run with no bound.** `cancelRun` in `src/service/research-service.ts` calls `tx.runs.update` with no `lock_timeout`. With a worker that SIGSTOP holds 0.405 seconds after its first finding, the cancel did not answer in 10 seconds (two measurements). With the worker stopped 0.219 seconds after its first finding, it answered in 0.0119 seconds. The time at which such a request ends is not verified.
- Browser check of 2026-12-03 (the acceptance 10 of T029 asks for it). Three records with agent-browser 0.31.1 and Chromium without a display: 37, 27 and 22 checks, and 0 fail. Each record has `steps.log` with the time of the day in UTC, a video with ten frames in a second and the same time on each frame, screenshots, `network.har` and the logs of the processes. The records and the scripts are in `browser/` and `scripts/` of the evidence of the session `work-00-session-1d8480307df33ece` of `task-e178eb77e3039497`. They are not in Git.
- Record 1 runs `bun run dev`. The submission opens the view at once. The cards arrive while the research runs, with no duplicate. The run ends `partial` after 0.9 seconds, and the report is the primary view with its caveat of coverage: 2468 characters on the page for 2551 in the artifact. A reload reads the snapshot, the log and the report, and shows the same text. The button **Copy Markdown** gives the 2551 characters of the artifact to the clipboard. A question without a stored answer ends `failed`, and the page shows its reason with no draft. Its 16 checks prove the proxy on the real server of the web client.
- Record 2 runs the same processes behind a relay. The relay stops the worker with SIGSTOP at the first finding of the run. A reload reads the snapshot, the first event (`events?after=0&limit=1`) and the stream at the watermark (`stream?after=7`). When the relay ends the stream, the client connects again with `Last-Event-ID: 7` and no duplicate. When the API stops, the page shows "Research updates unavailable" and stops the elapsed time at 0:03. When the API answers, the message leaves and the elapsed time goes on. A cancel shows "Research cancelled" 0.34 seconds after the click, and the cards stay.
- Record 3 runs the real service with a store in memory (`fixture-api.ts`), which publishes the chunks of a draft. A draft 809 pixels wide streams beside three finding cards. While the verification is pending, the draft keeps its note and no status is "complete". When the report arrives, the scroll position of the region stays at 150 pixels and the page shows "Verified with revisions". A report stored with unsafe Markdown keeps only its three links to captured sources. A stream that ends in the middle of the draft connects again with `Last-Event-ID: 32`, with no duplicate.
- The command `record` of agent-browser 0.31.1 keeps one frame for each change of the page, so its video is shorter than the session. `scripts/record.ts` reads the frames through the debugging port instead. `find` has no action `select`: use `agent-browser select "label select" deep`. The browser without a display gives no content to `agent-browser clipboard read`, so the check intercepts `navigator.clipboard.writeText` in the page.
- After a reload, the form shows the topic of the run with the default mode and the default writer: `follow` in `research-screen.tsx` restores the topic only. Record 2 shows `['quick', 'default']` after the reload of a run in the mode Deep. The reason of a failed run has no role (`research-progress.tsx`, line 90).
- A block of the file of the cleanup must end with an empty line. `registerCleanup` in `spikes/absurd-coordinator/testing/resources.ts` appends its block with no separator before it. A block that ends with no line break, for example from a command substitution, makes the next block begin on the line of the end marker. Bash reads that line as a comment.
- Work for later tasks: T033 names the proof of the clause of the web client for the exit of Milestone 1. T057 makes the draft, the final report and the partial states clear, and its recorded check needs a streaming draft. T051 gives the cancel a bound. T120 adds the control to stop and finalize. T070 adds the history list and the download.

### A create request with a 5xx and the reservation of the runner (T114)

Built on 2026-12-03 (task T114). The [research note](/notes/2026-12-03-t114-create-5xx-reservation.md) has the sources, the commands and the open parts. The logs are in `evidence/t114/` of the session `work-00-session-a575df09c4ceda5b` of `task-b0bf6506a0529f07`. They are not in Git.

- **The service validates the snapshot of a new run before the commit.** `createRun` in `src/service/research-service.ts` makes the run, the snapshot that passed its schema, and the first task of the coordinator (with scheduling) in one `store.transaction`. Before the change, a service without scheduling committed in `store.runs.create` and validated after the commit. A service with scheduling committed the run and its task, then validated. In the two cases, a snapshot that its schema refused gave 500 `internal_error` and left a run that can spend.
- **The cause on this build is a duration variable above the range of the integers of the contract.** With `RESEARCH_FAST_WALL_CLOCK_MS=9007199254740992` (2^53), the entry started. `GET /v1/capabilities` and each create request answered 500 `internal_error` "Unexpected error". After one create request, PostgreSQL held the queued run with its key and its first task of the coordinator. The entry reads `RESEARCH_<MODE>_WALL_CLOCK_MS`. Of the three limits that it reads, only the cost has `_MAX_` in the name of its variable (`RESEARCH_<MODE>_MAX_COST_USD`).
- **The entry refuses a duration above the safe integers.** `numberAboveZero` in `src/api/configuration.ts` requires `Number.isSafeInteger` for the four variables of a duration. The message is `Invalid RESEARCH_FAST_WALL_CLOCK_MS: "9007199254740992" is not an integer above 0.` zod 4.6.7 refuses an integer above 9007199254740991 with the reason `too_big`. The costs need no such rule: the entry already refuses a value that `Number` cannot make finite.
- **The runner charges the reservation of a create request that gets a problem of 500 or above as a charge that is not known.** `_research` in `eval/harness/runner.py` calls `admission.settle()` for that case and `admission.release()` for each problem below 500. Before the change, each problem released the reservation. A batch then stated 0.00 USD not known and 6.00 USD available after a create request that made a run of a reservation of 0.35 USD. The detail of the result states `A run can exist with the idempotency key {key}`. The reason of the task is the code of the problem.
- The API of this build has one problem of 500: `internal_error`. The published document declares no problem of 503. `internal_error` is a problem of the batch, so the batch admits no other task after it. The runner decides with the status of the problem and not with its code, so a 5xx of a proxy has the same charge. An error of HTTP with no problem document was already a lost answer (`ApiTransportError`).
- **Two causes of a 5xx after the commit stay.** (1) The store can throw after it committed, for example when the answer of the commit is lost. The service then cannot know whether the run exists. (2) The route validates the public run after `createRun` returned (`jsonBody(ResearchRunSchema, ...)` in `src/api/routes.ts`), so a defect of the mapping of `publicRun` would refuse a run that exists. The runner covers the two causes with the reservation charged as not known.
- **The API hides a `ContractValidationError` of the service.** `this.use` changes it to `ServiceError('internal_error', ..., { issues })`. `problemOf` returns `internal_error` as it is, so the response is 500 with the detail "Unexpected error" and no member `issues`. The API writes `API request failed` with the error on stderr. Only a `ContractValidationError` that the adapter raises gives "A result of the service does not agree with the contract." with `issues`.
- **A repeated create request must not reach the first task of the coordinator.** In `createRun`, the first task is for the outcome `created` only. An intermediate version of the change let the outcome `existing` admit the task and dispatch it. The test `with scheduling, a repeated request admits no task of the coordinator and dispatches nothing` in `tests/service.test.ts` fails on that version (`tasks.admit` has 2 calls) and passes on the final code.
- **Open: a wall-clock limit that is a safe integer can be above the range of a date.** With `RESEARCH_FAST_WALL_CLOCK_MS=9007199254740991`, the entry starts and a create request answers 202. When the research starts, `deadlineOf` (`src/service/snapshot.ts`, line 58) computes a date outside the range of the schema. At 2^53 − 1, `toISOString` throws `RangeError: Invalid Date`. At 8e15, the snapshot refuses `deadlineAt` with "Invalid ISO datetime". Each read of the run then answers 500. The followup has the key `api-entry-wall-clock-above-date-range`. The probe is `scripts/probe-date-range.ts` in the evidence directory.
- **A probe of the handler in `production` needs a key.** `createApiHandler({ apiKey: null, environment: 'production', ... })` answers 401 to each request. The first probe of T114 recorded 401 and no row, which proved nothing. I removed that log and sent `Authorization: Bearer` in the second probe.
- Two cases of one test of `tests/persistence.test.ts` share one database. A fixed identifier of a run in the two cases makes the second `runs.create` conflict on the primary key. The store then throws `conflict` with "The store made no run for the idempotency key". Give each case its own identifier.
- Tests: 2 tests of the runner with the stand-in (`create-error` and `overloaded` in `CREATE_PROBLEMS` of `eval/tests/api_stub.py`), 2 tests of the service on the store in memory, 1 test of the HTTP handler, 1 test on PostgreSQL (without and with scheduling) and 3 cases of the entry in `tests/api.listen.test.ts`. Each test fails on the source before the change: the logs `*-before*.log` in the evidence directory.
- `python3 -B -m unittest discover -s eval/tests` gives 241 tests and 0 failures in the work tree. `bun run verify` passes on a copy of the tree in 475 seconds: 2,853 tests of Bun and 0 fail, then the tests of Python and the check of `modegolden`.

### Source independence and selective adversarial verification (T040)

Built on 2026-12-03 (task T040). The [research note](/notes/2026-12-03-t040-source-independence-and-adversarial-verification.md) has the sources, the commands and the open parts. The logs are in `evidence/t040/` of the session `work-00-session-a5d5df830240c4ee` of `task-791331b060ebc0f5`. They are not in Git.

- **A source can state its independence group, and the ledger keeps it.** `SourceSnapshot.independenceGroup` is optional. The ledger refuses a blank group and a group above 200 characters at the location of the member. `independenceKey` (`src/research/evidence/claims.ts`, line 66) gives `group:<name>` when the source has a group. Without a group, it gives `excerpt:<text>` for a passage longer than 40 characters, else `host:<name>`. So a copied passage counts once on each host. A report in other words on another host counts twice, because only the fixture adapter and the local corpus adapter state a group (`SearchResult.independenceGroup`).
- **Two claims with one meaning stay two claims until a verdict.** `proposeMergeCandidates` gives the similar pairs with their meaning differences, and merges nothing. A certain verdict `duplicate` of the decision provider joins the two statements, and the merge keeps each evidence link and each raw candidate claim. The comparison takes the supported claims of one required question (at most 300), because its cost grows with the square of their number. A statement in other words under another question makes no pair.
- **A contradiction that a rule finds is a candidate.** `contradictsByRule` finds two forms only: a clause that denies the claim, and a clause with the same subject words where each statement states a number that the other lacks. The verdict comes from `judgeClaims` of the decision provider. A relation that is uncertain at the threshold goes to the unresolved contradictions.
- **The ledger stores verdicts in one list.** `ledger.verdicts` has three kinds: `relation` (a claim and a passage), `duplicate` (two statements) and `answer` (the screening of a pivotal claim). The migration `0005_evidence_verdicts` adds the column `verdicts` to `evidence_ledgers`. `recordVerdicts` is idempotent by the key of the verification task, and a frozen ledger refuses a batch.
- **The verification is selective.** A task takes at most 200 pairs (4 requests of 50 pairs), 3 pivotal claims and 4 second checks. A pivotal claim gets `screenAnswer` with `pivotal: true`. An uncertain screening goes to the research model, and its verdict states `uncertain: true`. A run has at most 24 verification tasks. An investigation has two kinds: the competing claims of a contradiction group on a material question, or a pivotal claim that the evidence does not establish. Each gets one branch with 3 queries, and a run has at most 2.
- **A verification task has 10 seconds and needs 1 second** (`VERIFICATION_BUDGET_MS` and `VERIFICATION_MIN_MS` in `src/worker/verification.ts`). The values come from the latencies of T004: Jev 180 to 250 ms at p95, and the research model 564 to 2,966 ms at p95. No run with the hosted providers timed a verification task. The research phase of the mode Fast is 8 seconds (`evidenceDeadlineMs`, `src/research/runs/presets.ts`, line 57), so a task has 8 seconds at most there, and less when the step admits it late. A task whose time ends states its open work (`remaining`, `deferred`), and a later task takes it. The same holds for a screening that waits for its check by the research model. The unresolved items of the dossier state an open escalation and each contradiction group. They do not state a pivotal claim that no task screened.
- **The sources of a branch have a rank.** A source with a certain judgment of a primary source comes first, and a repetition (`repeated: true`) comes last (`src/worker/jobs.ts`, line 326). The evidence link of that source gets `sourceTier: 'primary'`. The tiers `blog`, `forum` and `unreliable` have no producer: the port has two judgments on a source only, its relevance and `primarySource`.
- **In a worker process of the live mode, `providers.decisions` is `undefined`.** `makeProviders` sets it only when the caller states it (`src/worker/providers.ts`, line 250). So `verify` is false (`src/worker/index.ts`, line 208). On this tree, a run in the live mode has no judgment of sources, no verification task, no screening and no second check. T109 owns the composition root.
- **The runner of the migrations refuses a migration without a file before it compares a checksum.** A test that changes a checksum must give each migration of the directory. With four migrations of five, the missing file masked the changed checksum. `MIGRATION_IDS` in `tests/persistence.test.ts` lists each migration. The number 0005 is taken, so the migration of the quota of T049 needs 0006.
- **A batch that names a stored source with another address succeeds and stores nothing of that source.** `appendBatch` rejects the source with `id_conflict`. It rejects each passage and each claim that quotes the source on its own. A test that adds a second document under one source id gets no claim and no error. Give each address its own source id.
- **A guard of the service counts each quoted status.** `the use cases have no copy of a rule of the lifecycle` (`tests/service.test.ts`) lists the statuses of `src/service/research-service.ts` in their order. A use case that compares the status adds one entry. `recordVerdicts` wakes the coordinator while the run is in research, as `recordEvidence` does.
- `tests/adversarial.test.ts` has 38 tests in 9 blocks. `bun run test` on the final tree gives 2,737 tests of the server and 204 tests of the web client, with 0 fail. `bun run verify` passes on a copy of the tree in 439 seconds: 2,941 tests of Bun and 0 fail, then the tests of Python and the check of `modegolden`.

## Method of work

### Proportionate evidence for a result

Decided on 2026-11-30. The delegate of the operator made the rule under the written mandate of the operator of 2026-11-27. The operator can overrule it with one message.

1. After the last test passes, the research note and its checks take about 30 minutes.
2. Each number that the summary of the result, the followups and the acceptance record cite has one check.
3. The other numbers of the note are read once against their record while the note is written. A statement that has no record is marked as not verified.
4. No sweep over all the numbers of the note, and no test of the checker with copies that have wrong numbers.
5. The tests, the mutation check and the evidence directory with its sums stay as the plan asks.
6. A part that is not verified at the end goes in the result as an open part or as a followup.

The reason, with the records that the operator log names. The workers of T024, T021 and T015 each added a step to the method of the last one. T024 wrote a builder with 848 checks for its note. T021 added four copies of its summary with one wrong number. T015 added a sweep that changes each of 574 numbers, and then a module that gives each number a source. The phase of the note took an hour or more in T021 and in T015. The checks found real errors in the followups of T015, so the rule keeps one check where an error has a cost. A long session of 2026-11-29 cost about 70 USD, so an hour on the note is about 34 USD for each task. The mutation check is not bounded by this rule, because its share of a session is not measured.

Source: entry 36 of the operator log in `/notes/2026-11-27-looper-run-tracking.md`.
