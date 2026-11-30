# Learnings

## 2026-11-27

- The baseline already has a TypeScript service interface, a Bun HTTP adapter and a versioned OpenAPI document. Reuse that boundary for the API-first design. [Server entry point](https://github.com/nibzard/durable-researcher/blob/master/src/api/server.ts) · [API routes](https://github.com/nibzard/durable-researcher/blob/master/src/api/routes.ts)
- Keep finding data in the public contract and json-render mapping in the web client. The API and worker can run without the web client.
- Open questions for implementation include stream behavior through the deployment proxy and schema parity between the client and API. See the [research notes](/notes/deep-sprinter-api-architecture.md).

### Benchmark design

- Reuse Durable Researcher's evaluator and add an HTTP runner for Deep Sprinter. Keep report generation and grading as separate stages. The upstream revision passed 125 offline tests. [Evaluation harness](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval)
- Use DRACO and ResearchRubrics for development. Start with four local fixture cases, 12 fixed live tasks and 20 held-out release tasks. Pin the task IDs and judge. Choose the judge and release budget during the pilot. See the [benchmark research notes](/notes/deep-sprinter-benchmarks.md) for checked results and proposed task IDs.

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
- All 16 paths of `spec.md` §10.1 exist at the pin. The treatment today is reference only, except for the datasets.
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
- Run body: the contract has no `campaignId` and no `links.pulses`. It adds `phase`, `eventWatermark`, `findings`, `stats`, `limits`, `timings` and `coverage`. `usage` adds `reportedCostUsd` and `pendingReservationCostUsd`.
- Source: the contract has no `contentRef`.
- Pending operations: ten operations answer `501 not_implemented` until tasks T015 and T016 connect them to the service. The contract does not publish this class.

Evaluation facts, for T030, T031, T032 and T043. The full data is in inventory section 7.

- The four `modegolden` tasks are placeholders. Upstream runs them with the real agent loop. No fixture path and no stored output exists.
- The benchmark runner sets a browse cache key that persists across runs. A timed-out child process is not stopped.
- The judge cache ignores the report content and the judge settings. A malformed judge response is stored as unmet.
- All 12 development tasks have a stored report. The per-task scores are in inventory section 7.5.
- Ten stored verdicts are parse failures that count as unmet. None of them is in the 12 development tasks.

### Upstream licensing and attribution

Checked on 2026-11-27. Commands, counts and open questions are in the [licensing research notes](/notes/deep-sprinter-licensing.md). Task T003 holds the operator decision.

- Upstream code has no license grant in writing. At revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840` the `README.md` ends with `## License` and the word `MIT` only. No `LICENSE`, `COPYING` or `NOTICE` file exists on any of the 21 branches. The `package.json` has no `license` field, and GitHub reports no license. [README](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/README.md#L350-L352) · [Package manifest](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/package.json) · [License endpoint](https://api.github.com/repos/nibzard/durable-researcher/license)
- No copyright holder is named. The source repository belongs to the `steel-experiments` organization ("Steel Labs"). GitHub user `nibzard` is the only contributor. `nibzard/durable-researcher` is a fork with an identical tree. [Source repository](https://github.com/steel-experiments/durable-researcher) · [Fork](https://github.com/nibzard/durable-researcher)
- The datasets are safe to use now. DRACO is under the MIT license with "Copyright 2026 Perplexity AI, Inc." [DRACO license](https://huggingface.co/datasets/perplexity-ai/draco/blob/ce076749809027649ebd331bcb70f42bf720d387/LICENSE). ResearchRubrics declares the MIT license on its Hugging Face card and in its GitHub `LICENSE` file. The copyright line in that file is a placeholder. [ResearchRubrics card](https://huggingface.co/datasets/ScaleAI/researchrubrics/blob/85de3115053d1453ed612caacf4a405edc1ad756/README.md) · [ResearchRubrics license](https://github.com/scaleapi/researchrubrics/blob/2dc80e2d4c38ddd80439517c259d93c6954b193f/LICENSE). Download both datasets from Hugging Face at the pinned revisions and keep the notices.
- The stored outputs wait for the operator: 208 verdict files, 211 reports, 5 usage sidecars and the four `modegolden` tasks. They are part of the upstream repository. [Verdicts](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/results) · [Reports](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/responses). Cite the published scores and read these files in place.
- Copying or adapting upstream code, prompts, tests or the evaluator also waits for the operator. A root `LICENSE` file waits too. Until then, read upstream as a reference and write independent code from the written behavior.
- Safe now without that decision: reading and citing upstream, and using the two datasets. Running the unmodified upstream checkout outside this repository for local benchmarking is also safe now. Commit no upstream file.
- Three drafts that are not published are in `docs/attribution/`. They are a license text, an attribution notice and an inquiry to the upstream maintainer. Task T003 uses the inquiry. Task T083 uses the license and notice drafts.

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
- Jev answers arrive in 174 to 186 ms at p50 and in 194 to 250 ms at p95. This holds up to 32 streams. A batch of three questions in one request has the same latency.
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
- The cleanup of an interrupted test runs `spikes/absurd-coordinator/testing/drop-database.ts` with Bun. It needs no `psql`. `testing/pg.test.ts` has thirteen tests: five for the private database and its cleanup, and eight for the throwaway cluster. So `bun run test` at the root runs 22 spike tests.
- `.github/workflows/ci.yml` starts a PostgreSQL 17 service and sets `TEST_DATABASE_URL`. The steps of the workflow passed in a local rehearsal in a clean checkout. GitHub Actions did not run the workflow on 2026-11-27.
- Bun 1.4.4 prints no line for a test that passes. The lines `N pass` and `N fail`, the line `Ran N tests across M files`, and the exit code show the result of a run. A check that needs a `(pass)` line fails for each passing run.
- The private database has `synchronous_commit` off, as the throwaway cluster has. A commit then returns without a wait for the write-ahead log on the disk. With the setting `on`, one terminal round came 1954 ms after the deadline on a loaded machine, and the limit is 1000 ms. In the same hour, a monitor of the host disk measured fsync waits of 1.9 to 5.1 seconds, and the statement log of the database container showed a commit of 2680 ms. In a private test container with a delay of 1500 ms on each flush of the log, the deadline scenario gave these results. Without the setting, the terminal round came 5053 to 9536 ms after the deadline in 3 rounds. With the setting, it came 17 to 113 ms after the deadline in 6 rounds. With the setting, the two spike test files passed on that server. [PostgreSQL: synchronous_commit](https://www.postgresql.org/docs/current/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT)
- Absurd stores the result of a handler after the commit of its last round. A test that reads the state of a task must wait for the exit of the process. The test of the coalesced completions read the state too early in 3 of 6 runs on the compose database. It now waits for the exit of the node. Its assertions did not change.
- The tests of the private database have a limit that tolerates a stall of the disk. The cause of a long duration of one of these tests is the disk, and not a defect of the coordinator. Each `drop database` of a database that exists forces a checkpoint of PostgreSQL, and the statement waits for the end of that checkpoint. On 2026-11-28, three of these checkpoints took 32.019 s, 22.816 s and 12.455 s. One test then timed out after 30000 ms in 2 of 3 rehearsals of a plan check. `STALL_MS` in `testing/pg.ts` is 60000 ms. The limit of a test or of a hook is its base time plus 60000 ms for each of its statements that create or drop a database. The base time is 30000 ms for the tests of the private database, and 60000 ms for a test that starts a real cluster. The hooks of `absurd-coordinator.test.ts` have their old limit of 60000 ms as the base time. In an emulation of that stall on 2026-11-29, each checkpoint waited 60 s. The base revision failed 4 of 10 tests with the message `timed out after 30000ms`. The new limits passed 13 of 13 tests in 365 s. [Source of PostgreSQL 16, `dropdb`](https://github.com/postgres/postgres/blob/REL_16_STABLE/src/backend/commands/dbcommands.c#L1796-L1800)
- When a test ends at its limit, Bun 1.4.4 sends SIGTERM to each process that the test file started and that still runs. It prints `killed N dangling process`. When the file starts its own cluster, that process is the postmaster. SIGTERM is the smart shutdown of PostgreSQL. The server then refuses each new connection with `the database system is shutting down`. So one test that waits too long makes each later test of the file fail also. Two experiments of 2026-11-29 show the signal and its effect. Record: `/notes/2026-11-29-t100-private-database-tests-disk-stall.md`. [PostgreSQL: Shutting down the server](https://www.postgresql.org/docs/17/server-shutdown.html)
- `create database` has the strategy `wal_log` on PostgreSQL 15 and later, and that strategy is the default. The server writes the template database block by block to the write-ahead log. It copies no file, and the creation forces no checkpoint. The strategy `file_copy` forces a checkpoint before and after the creation. A server before 15 has no strategy, and it copies the files. `createPrivateDatabase` sends `with strategy = wal_log` on PostgreSQL 15 and later. The clause has no parentheses: PostgreSQL refuses `with (strategy = wal_log)` with the code `42601`. In a probe with an emulated stall of 3 s on each checkpoint, the creation with `file_copy` took 6027 ms, and the creation with `wal_log` took 12 ms. [PostgreSQL: CREATE DATABASE](https://www.postgresql.org/docs/17/sql-createdatabase.html)
- When a statement fails after the throwaway cluster started, `createPrivateDatabase` stops the cluster with a fast shutdown and removes its directory. The error is the error of the statement. When the stop fails, the helper reports the reason on `console.error`. The error is still the error of the statement. Before 2026-11-29, the cluster stayed up with its directory in that case.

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
- `src/api/routes.ts` has one handler for each operation. `/healthz`, `/v1/openapi.json` and `/v1/capabilities` are complete. Each other handler validates the request and then answers `501 not_implemented`.

Evidence:

- `tests/api.openapi.test.ts` has 37 tests. They check the structure of the document, each endpoint of the table, the parity of the document with the router, the error classes, the authentication and the request rules. A request that follows the document reaches the handler of each operation.
- The test reads the contract through HTTP and through the document. From `src/api` it imports only `createApiHandler` with the options `apiKey` and `environment`, `API_OPERATIONS`, `PROBLEM_STATUS`, `ProblemError` and `problemResponse`. It does not import the request validators. For that reason it stays green when tasks T015 and T016 connect the handlers and change the validators. It also tolerates the removal of the class `not_implemented`.
- 25 deliberate defects in the contract and in the code each made at least one test fail. Examples are a removed header, a changed limit, a removed operation and a plain 404 for an unknown route.
- One defect is not in that count: a changed default of `limit`. No test can see the default before a handler returns a page. Task T015 must prove the defaults through HTTP.
- The official OpenAPI 3.1 schema (version 2022-10-07) reports no error for the document. Each example agrees with the schema next to it. The check used Python `jsonschema` 4.10.3 in isolated mode on 2026-11-27. [OpenAPI 3.1 schema](https://spec.openapis.org/oas/3.1/schema/2022-10-07)
- `tsc --noEmit` passes.

Staging of the run type. Five members of `ResearchRun` are optional: `usage`, `deadlineAt`, `limits`, `timings` and `coverage`. The service returns their data in task T025. The adapter omits a member until the service has its data. It does not return a zero or a placeholder.

Work for later tasks:

- T014: the run snapshot must return the effective configuration (`topic`, `depth`, `optimizeFor`, `harness`). `params` is a required member of `ResearchRun`, and events do not carry these values. The request hash of the idempotency key covers the same values.
- T015: replace each `throw notImplemented(...)` in `src/api/routes.ts`, except the stream. Pass `principal.ownerId` to each service call. Map the application statuses to the public `status`. Read `stats` and `phase` from the events up to `eventWatermark`, so that the snapshot stays consistent. Map the typed error for an unavailable writer mode to `harness_unavailable`. Prove the defaults through HTTP: `limit` 20, `depth` `quick`, `optimizeFor` `balanced` and a trimmed `topic`. Keep `tests/api.openapi.test.ts` green when the contract changes. The planned write paths of T015 do not contain that file.
- T016: implement the stream as the document describes it. Each frame has the lines `id:` and `data:` and no `event:` line. `after` wins over `Last-Event-ID`. The stream is the last pending handler. Remove the class `not_implemented` and the function `notImplemented` with it. The planned write paths of T016 do not contain `tests/api.openapi.test.ts`.
- After T015 and T025: return `usage`, `deadlineAt`, `limits`, `timings` and `coverage` in each run response, and make the five members required. No task after T025 has `src/api` in its planned write paths. `GET /v1/capabilities` must also return the capabilities of the service (acceptance 7 of T025). At this revision the handler returns the constant `DEFAULT_CAPABILITIES`.
- T026: the README and `.env.example` must document `DEEP_SPRINTER_API_KEY`. Acceptance 4 needs a JSON Schema validator for OpenAPI 3.1 in `bun test`. The package has no dependency for it.
- T027: import `src/api/openapi.json` to derive the client types.

Open questions:

- The test suite has no JSON Schema validator, because the package has no dependency for it. `bun test` does not compare the examples of the document with their schemas. Task T026 needs this check for its acceptance 4.
- Stream behavior through the deployment proxy is open. See the [API architecture research notes](/notes/deep-sprinter-api-architecture.md).
- The Zod schemas of task T008 and the document describe the same public types. No test compares the two.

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

- T014 and T025: change the schema, the fixture and the test in one change when `RunSnapshot` gets a member. Validate the result of a use case with `parseContract` before the service returns it.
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
- `tests/fixtures/parallel` has 27 recorded answers. 21 are answers of the live API of 2026-11-29, and 6 are built from the documentation of 2026-11-28. The member `source` of each file states the origin of the answer. `tests/providers.parallel.test.ts` has 120 tests. No test reaches a network.

Decisions:

- The adapter has `search(request, context)` and `extract(request, context)`. spec.md §4.4 makes provider-managed extraction the default in V1, so extraction sits behind the `extract` port of the same adapter.
- Each call goes through `createProviderCaller`. The caller ends the call at the earlier one of the deadline of the stage and the limit of the adapter. The limits are 15 seconds for a search and 60 seconds for an extraction, and both are configuration. The adapter does not retry.
- A search request has `search_queries` with one entry, the query of the request. It has `mode`, and `advanced_settings.max_results` only when the request states a maximum. It has no `objective`. The live API accepts this form.
- The request states at most `limits.queryChars` code points of the query, and that limit is 200. The live API uses only the first 200 code points of a query and cuts the rest. Before 2026-11-29, a query above `limits.queryChars` gave `invalid_input`. Now the adapter cuts the query, and the port refuses a query only above its own limit of 4,000 code points.
- The mode `fast` of the port maps to the mode `fast` of the provider, and `deep` maps to `advanced`. A request without a mode takes `fast`. Both names are configuration, as are the two endpoints, the prices, the limits, the two time limits and the names of the headers. `DOCUMENTED_PARALLEL_CONFIGURATION` states the values of the documentation and of the live API of 2026-11-29, and a test pins each value.
- An extraction request has `urls` and `advanced_settings.full_content: true`, because the provider gives full content only on request.
- A maximum of results above `limits.maxResults` becomes that limit. The live API reduced 21 and 50 to 20 and stated a warning. So the reservation of a call covers no more results than the service returns.
- A page of a search answer gives no result in two cases. The page has no excerpt text, or its link is one that the contract refuses. The other results of the answer stay. Before 2026-11-29, a refused link failed the whole call with `invalid_response`. The part "Links that the contract refuses" states the count and the reason of this decision.
- The excerpts of the page make one snippet, and a blank line separates them.
- The publication date is the first instant of the day in UTC. It is present only when the provider states a day that exists in the form `YYYY-MM-DD`. Each other value means that the day is not known.
- The title is the title of the provider. Each run of whitespace becomes one space, and the whitespace at the ends is removed. Then the title is cut to 300 code points. A page with no title that the contract permits gets the host of its link, with the port of the host.
- A page of an extraction answer gives a snapshot `full_content` when it has full content, and a snapshot `search_excerpt` when it has only excerpts. A page without text gives no snapshot, and so does a page with a link that the contract refuses.
- The provider states no price in its answer. So each call states an estimate from the price list. For a search, the estimate is the price of the mode and the price of the results of the answer above the included results. For an extraction, the reservation before the call counts each link of the request. The estimate after the call counts the pages of the answer, because `usage` counts those (live). The ledger gets the reservation before the call and the estimate after it. A call that was sent and failed keeps an `uncertain` charge of the amount of its reservation.
- `httpFailureCode` gives the code of a status. A 429 gives `rate_limited`, 401 and 403 give `authentication_failed`, 408 gives `timeout`, a 5xx and a failed connection give `provider_unavailable`, and each other 4xx gives `provider_rejected`. Of these codes, only `rate_limited`, `provider_unavailable` and `timeout` are retryable (spec.md §7.2).
- The adapter reads the header `retry-after` of each answer with a status that is not a success. A number of seconds or an HTTP date gives the member `retryAfterMs` of the `ProviderError`, in milliseconds. The adapter does not wait. The record of an attempt in the ledger has no member for the delay, so a scheduler reads the delay from the error.
- `ProviderAnswer` has no member for the quota and the rate-limit headers. So the adapter keeps the headers of the last answer in `lastHeaders()`: `operation`, `status`, `rateLimit`, `quota` and `retryAfterMs`. The result is `undefined` before the first answer. A call that reached no answer keeps the state of the last answer.
- `DOCUMENTED_PARALLEL_CONFIGURATION` has `headers.rateLimit: []` and `headers.quota: []`, because the live API sent no such header in 872 answers. So `lastHeaders()` gives two empty records for Parallel. A configuration can name a header, and the adapter reads it when the provider starts to send it. A name has no case.
- The adapter sends the key in the header `x-api-key` and states it nowhere else. Each message of an error removes the key when text from outside contains it, because a provider can state a key that it refuses.
- The key must have 1 to 4,096 visible characters of American Standard Code for Information Interchange (ASCII), and no space. The client of the runtime refuses another character, and it removes a space at an end.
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
8. spec.md §4.4 asks to keep optical character recognition out of the default path. For an image, the provider added the description of a model to the content (live). The adapter cannot separate that text from the text of a page. A scanned document was not tested.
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

- `tests/providers.parallel.test.ts` has 120 tests. They use a fixed clock and a client that gives recorded answers. The client of the runtime refuses each call, and a check after each test proves that no test reached it.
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

Built on 2026-11-29 (task T018). `src/providers/generation` has the `ResearchModel` of spec.md §9 on a model of constrained JSON generation. `src/providers/cerebras` has the hosted adapter for `qwen-3.8-27b` of Cerebras (spec.md §3, §5.1). The same interface admits a self-hosted generation adapter. Such an adapter needs only a provider name and `complete(request, context)`. A fake Hypertext Transfer Protocol (HTTP) server on the loopback interface answers each test, and no test reaches a network. The live smoke of T018 made one call of each operation to the deployed model, and one more call of extraction. The [research notes on the Qwen adapter](/notes/2026-11-29-t018-qwen-research-model-adapter.md) have the sources, the commands and the open questions.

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
- `tests/fixtures/cerebras` has 9 answers: 2 that T004 recorded, 3 that are scripted and 4 that the live smoke recorded. `tests/providers.cerebras.test.ts` has 109 tests.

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
- A plan needs at least one required question and at least one branch. A branch needs at least one query, and it must serve at least one required question by a number of the answer. Each query must be a valid search request by the rule of the port, so a query above 4,000 characters is a defect. The model states no identifier. The adapter gives `rq-1`, `branch-1` and so on.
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

- `tests/providers.cerebras.test.ts` has 109 tests and 1,115 calls of `expect()`. A fake HTTP server on the loopback interface answers each request. In a test, the client of the runtime accepts only a call to the loopback interface. A check after each test proves that no test tried another host.
- Acceptance item 1: each request has `response_format` with `strict: true`. A truncated answer gets one repair. A second truncated answer ends the call, with no third request. Text that is not JSON gets one repair without an assistant message. An answer of another form gets one repair that shows the model its JSON.
- Acceptance item 2: one test reads the table of limits of the adapter and compares it with spec.md §5.1, role by role.
- Acceptance item 3: a request states `reasoning_effort` and none of the fields that T004 refused. One test gives a stream that carries reasoning to the adapter, and it proves that the reasoning is in no result, error, message or record.
- Acceptance item 4: the fake server answers a success, a truncated answer, a 429, a 400 and a 5xx. A raw TCP server cuts the body of one answer.
- `tests/providers.test.ts` needs no change and passes its 256 tests. `tests/providers.parallel.test.ts` needs no change and passes its 108 tests. The three files pass 473 tests together.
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

### Exa search adapter and retrieval policy

Built on 2026-11-29 and on 2026-11-30 (task T036). `src/providers/exa` has the complementary search adapter of spec.md §4.4 for Exa. `src/providers/retrieval` has the retrieval policy of spec.md §4.4. The policy selects the search provider of a query, it bounds the new attempts after a failure, and it removes the repetitions after retrieval. The worker makes the policy in `makeProviders`, and its branch job calls `retrieve`. The same result closes two findings on the adapter of Parallel. A link that an extraction could not read has a typed status. The request of an extraction bounds the content of each page. The third finding (the form of the request and its fast mode) is a decision: the request to Parallel keeps one query and no `objective`, and each search of a branch is in the mode `fast`. No test reaches a network. No call went to the API of Exa, because the environment had no `EXA_API_KEY`. T037 provides the key, and T038 validates the contract on the live API. The [research notes on Exa and on the retrieval policy](/notes/2026-11-30-t036-exa-and-retrieval-policy.md) have the sources, the commands and the open questions.

Layout:

- `src/providers/exa/contract.ts` has `ExaConfigurationSchema`, `DOCUMENTED_EXA_CONFIGURATION`, the schema of an answer, `searchResultsOf`, `searchBodyOf` and `searchChargeMicroUsd`.
- `src/providers/exa/http.ts` has `errorTextOf`. It reads the envelope of an error of Exa.
- `src/providers/exa/index.ts` has `createExaSearchProvider(options)`. The options are `apiKey` and `configuration`, and the optional `ledger`, `now` and `fetch`. The provider has `provider`, `ledger`, `search` and `lastHeaders()`. It has no `extract`. The full content of a known link stays on the adapter of Parallel.
- `src/providers/http.ts` has `httpFailureCode`, `retryAfterMsOf`, `withoutSecret` and `headerValuesOf`. They were in `src/providers/parallel/http.ts`. The adapters of Cerebras, Jev, Parallel and Exa import them from the new file, so the four adapters agree. The file also has `startOfBody`.
- `src/providers/sources.ts` has `startOf`, `BLANK`, `pageTitleOf` and `snippetOfParts`. They were private in the adapter of Parallel. The two adapters share them now.
- `src/providers/retrieval/contract.ts` has the purposes, the configuration, the schema of the request, `normalizeQuery`, `uniqueQueries`, `retrievedResultsOf`, `mergeResults` and the types of a result and of an outcome.
- `src/providers/retrieval/index.ts` has `createRetrievalPolicy(options)`. A policy has `default`, `complementary` and `retrieve(request, context)`.
- `src/providers/index.ts` has `ExtractStatus`, `UnreadLink`, `ExtractOutcome` and the optional member `extractWithStatus` of `SearchProvider`.
- `src/providers/parallel` has `extractWithStatus`, `unreadLinksOf` and the limit `pageContentChars`.
- `src/worker/providers.ts` makes the policy in `makeProviders`. `src/worker/jobs.ts` has `WorkerProviders.retrieval`, and the branch job calls `retrieve`. `src/worker/index.ts` reads `EXA_API_KEY`, and its start log names the search adapters of the process.
- `tests/fixtures/exa` has 8 built answers: a success, an answer without a result, no answer before the limit of the adapter, a 400, a 401, a 429, a 503 and an answer without highlights. No file comes from the live API. Each file states that in its member `source`. `tests/fixtures/parallel/extract-bounded.json` is a recorded answer of the live API of Parallel to a request that states a bound on the content of a page.
- `tests/providers.exa.test.ts` has 90 tests and `tests/providers.retrieval.test.ts` has 103 tests. The two files are new. `tests/providers.parallel.test.ts` has 136 tests and `tests/worker.test.ts` has 87.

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
- A result gives no `SearchResult` in three cases: it has no `url`, its link fails `SourceUrlSchema`, or its highlights have no visible text. The other results stay. The reasons are those of the adapter of Parallel: the provider billed the request, and a new attempt gives the same links.
- The highlights of a result are its snippet. A blank line separates them. The title is the title of the provider, or the host of the link when no title passes the contract.
- `publishedDate` becomes `publishedAt` only when it is an ISO 8601 date-time that the contract permits. The documentation states the date as an estimate.
- Each HTTP status gives the code of the shared mapping. A 429 gives `rate_limited` with `retryAfterMs` when the answer states the header. A 401 and a 403 give `authentication_failed`. A 402 and each other 4xx give `provider_rejected`. A 408 gives `timeout`. A 5xx gives `provider_unavailable`. A connection that fails gives `provider_unavailable` with the detail `connection`.
- The message of an error states the `error` of the envelope with at most 200 code points, and its `tag` with at most 64. An answer without a message gives the start of its body. The key is replaced by `[redacted]`.
- `lastHeaders()` gives the status of the last answer, the headers that the configuration names and that the answer had, and `retryAfterMs`. The documented configuration names `x-exa-queued` and `x-exa-queue-ms`, and no header of a quota. The documentation states none.
- The provider states a charge as an estimate in `costDollars`. The adapter does not read it. It computes an estimate from the price list: the price of the type, and the price of the results above 10. The reservation before the call uses the maximum of the request, or 10.
- The key must have 1 to 4,096 visible ASCII characters. The adapter sends it in one header and states it nowhere else.

Decisions on the retrieval policy:

- The purpose of a query selects one provider. `broad` is a query on the topic, `semantic` is a query that needs its meaning, `niche` is a difficult query or a query that few pages cover, and `independent` is a search for sources that do not depend on the other sources. The documented configuration maps `broad` to Parallel and the three other purposes to Exa. A request without a purpose is `broad`.
- A query goes to the other provider in two cases only: after a failure of the first, and as a hedge of a critical gap. So no query goes to both providers by default.
- No caller states a purpose today. The plan states each query as a string, and the branch job calls `retrieve({ query })` (`src/worker/jobs.ts`, line 95). So each query of a run is `broad` and goes to Parallel. Exa receives a query only after a failure of Parallel, or as a hedge. The plan or the loop must state the purpose of a query, so that Exa receives the queries of its purposes (T023).
- The mode is `fast` unless the request states `deep` with the gap that it closes. The schema of the request refuses `deep` without `gap` (`invalid_input`, detail `request.gap`).
- The branch job of the worker sends each search in `fast`. Before this result, the branch job sent the mode of the run (`run.request.mode`). A run in the mode `deep` sent `advanced` to Parallel for each query of a branch. That mode costs five times `fast` and takes about 3.5 times longer (T021). T039 states the gap that a deeper search closes.
- One retrieval makes at most `limits.attempts` calls. The documented value is 2. A call that failed counts, and a call that hedges another counts.
- A call that someone cancelled gets no new attempt. A failure that a new call cannot change gets none: `invalid_input`, `authentication_failed`, `provider_rejected`, `invalid_response` and `adapter_error`. So an account without credits (402) gets no new call.
- After a failure that can succeed on a new call (`timeout`, `rate_limited`, `provider_unavailable`), the policy reads the delay that the provider stated:
  - A stated delay of at most `maxRetryDelayMs` (5,000) gives a new call to the same provider. The policy waits for that delay and for a jitter of 0 to `jitterMs` (500).
  - Without a stated delay, the policy switches to the other provider. Without another provider, it makes a new call to the same provider after `backoffMs` (500) and the jitter.
  - A stated delay above `maxRetryDelayMs` gives a switch, and no new call without another provider.
- A new call starts only when its delay and `minAttemptMs` (2,000) fit before the deadline of the context. So a new attempt needs time and budget (spec.md §4.4). With at most one new attempt, the exponential backoff of spec.md §7.2 has one term here.
- The hedge serves a critical gap only (spec.md §4.4). The request must state `critical: true`, the policy must have two providers, and an attempt must be left. When the first call has no answer after `hedgeDelayMs` (2,000), the other provider gets the same request. The first answer wins, also an answer without a result. The policy then ends the other call and records it as `cancelled`, or as `succeeded` when it ended first.
- The hook `reserve` pays for each call before it starts. It gives the handle of the reservation of the call, or `undefined` when the budget admits no call. The policy makes no reservation of its own. When the budget refuses the first call, the retrieval gives no result and states `refusedBy: "budget"`. When it refuses a new call, the retrieval throws the error of its last call.
- `RetrievalOutcome` states the results, the count of the results that the contract refuses, the count of the repetitions, the calls and the duration. Each call states its provider, its kind (`first`, `retry`, `switch` or `hedge`), its outcome, its duration, its number of results and its wait.
- The policy normalizes a query before dispatch: the composed Unicode form NFC, one space for each run of whitespace, and no space at an end. The case stays. `uniqueQueries` removes a repetition in a list of queries. The branch job applies it to the queries of its task.
- The policy removes a repetition after retrieval. A result repeats a source when its canonical link and its content hash are those of a result before it. Two links are two sources when their canonical links differ. The canonical link keeps the path, the query and a fragment that has content. So two versions, two date ranges or two editions stay separate. The same link with another snippet is another capture.
- A result whose snippet is at two or more distinct links is a repetition. It ranks after the other results, and it states `repeated: true`.
- A `RetrievedResult` keeps the time of retrieval, the date of publication when the provider stated one, the SHA-256 digest of the snippet, the exact snippet, the canonical link and the rank of the provider. `captureType` is `search_excerpt`: the snippet of a page is not a passage of a source that a reader inspected. Only `extractWithStatus` gives `full_content`.
- The policy has no ranker of a primary source. It ranks the repetitions last only. The type of a source (an official document, original research or direct data) needs the classification of the decision provider (T040).
- The policy has no circuit breaker. It makes the first bounded retry only (T050).
- Without `EXA_API_KEY`, the live mode of the worker makes no adapter of Exa. The policy then has Parallel only, and it uses `ONE_PROVIDER_RETRIEVAL_CONFIGURATION`. With the key, the policy uses `DOCUMENTED_RETRIEVAL_CONFIGURATION`. A custom configuration that names the role `complementary` refuses the start of the worker when the adapter of Exa is absent. The fixture mode and the corpus mode use the configuration for one provider.
- A long query does not reach the two providers in the same form. Parallel gets its first 200 code points, and Exa gets the whole query (at most 4,000 code points).

Decisions on the two findings of Parallel:

- `SearchProvider` has the optional member `extractWithStatus`. It gives `ExtractOutcome` with `snapshots` and `unread`. An `UnreadLink` has its `url` and one of four statuses. `provider_error`: the provider states an error for the link, with its `error_type` and its HTTP status when it stated them. `no_text`: the answer states the page, and the page has no text. `repeated_link`: an earlier link of the request gave the snapshot of the same page. `missing`: the answer states neither a page nor an error. Each link of the request is the link of a snapshot or is in `unread`, once.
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

Evidence:

- `tests/providers.exa.test.ts` has 90 tests. Acceptance item 1: the built answers for a success, an answer without a result, no answer before the limit, a 429 and a 503. Each file of `tests/fixtures/exa` is the input of a test. The adapter sends the key in one header, and no message of an error states it.
- `tests/providers.retrieval.test.ts` has 103 tests on scripted adapters and a clock that does not move. Acceptance item 2: a query goes to one provider for each of the four purposes, and to the other provider only after a failure or as a hedge. Acceptance item 3: a request without a mode is `fast`, and `deep` without `gap` gives `invalid_input`. Acceptance item 4: a stated delay gives a retry with a jitter, a timeout and a 5xx give a switch, and no new attempt starts when the time does not fit. Acceptance item 5: 12 pairs of two links (9 pairs of two sources and 3 pairs of one source) state what merges and what stays separate. Acceptance item 6: each result keeps its time, its date, its digest, its text and its rank, and a repetition ranks last.
- The same file has 13 tests on the policy with the two real adapters and recorded answers. A 429 of Parallel with `retry-after: 0` gives a second call to Parallel. A timeout and a 5xx of Parallel give a call to Exa.
- `tests/providers.parallel.test.ts` has 136 tests. Two tests on a recorded answer of the live API of 2026-11-29 prove the typed status. The recorded answer `extract-bounded.json` proves the cut of a page above the bound.
- `tests/worker.test.ts` has 87 tests. The live mode without `EXA_API_KEY` starts with Parallel only. With the key, a failed search of one provider goes to the other. The branch job searches each distinct query once in the mode `fast`, and the result of the task states the calls of the retrieval. Two tests prove that the entry of the worker gives the configuration of Exa and the configuration of the policy of the caller to the adapters.
- The report of `bun test` on the root suite has 2,049 tests in 21 files, with 0 failures and 0 tests skipped. No group has two tests with one name.
- `bun run typecheck` passes on the final tree. `bun run verify` passes on a copy of the final tree: 2,051 tests, 0 fail, in 113 seconds.
- Mutation check in the added lines of `src` (`evidence/mutation/` of the work session of T036): 635 mutants in the 11 files of the providers that have one, and 44 mutants in the 3 files of the worker. 602 mutants are detected. 71 survivors have a reason in `evidence/mutation/survivors.json`. 6 mutants stopped without a summary of the tests (a hang or a crash, which is a detection). 26 survivors of the first passes died after 13 new tests and new assertions. One of them was a gap and not an equal mutant: without `Math.round`, a `retry-after` value such as `1.005` gave no delay, because the product by 1,000 is a little below an integer. Two cases in the table of `retryAfterMsOf` prove the delay now.

Work for later tasks:

- T037 (operator): the key of Exa. The plan Starter is free and needs no payment method (documentation). The limit is 10 QPS for `/search`.
- T038: record the answers of the live API for each part that remains unverified above, and replace the built answers by recorded answers.
- T023: the coordinator sends its first broad search through `retrieve` with the purpose `broad`. It removes the repetitions of the normalized queries of the run before dispatch. The branch job removes them inside one task only.
- T039: the follow-up of a gap sends `mode: "deep"` with `gap`. A critical gap sends `critical: true`, which starts the hedge.
- A new task of round m4 (the finding `retrieval-full-content-extraction-step` of T036): no step of the worker calls `extractWithStatus`, so the worker has no passage of an inspected page of a source. The step fetches the full content of a source whose excerpt is insufficient for an important document. It is off by default, and the exit of Milestone 2 does not need it. It depends on T023 and T039.
- T025: `reserve` is the point where the budget admits a call or refuses it. The worker gives a random handle to each call today. The result of a branch task states `refusedByBudget`.
- T040: rank a primary source above a repetition. The policy marks the repetitions only.
- T049: the admission control counts the calls to each provider. Exa states 10 QPS on the plan Starter for `/search` and 5 QPS for the deep types. Parallel states 600 requests in 60 seconds (T021). `RESEARCH_MAX_SEARCH_INFLIGHT` is 64 in `.env.example`. A call takes about one second, so 64 calls in flight can reach 64 queries a second. That is above the limit of each provider.
- T050: a circuit breaker for a provider that fails on each call of a run. The policy makes one new attempt only.
- T108: the size of the highlights of a result of Exa is not known (see the parts that remain unverified). The limit of a passage is 1,000 code points. The label of a passage for the model of extraction is "passage of source N" for a search snippet and for a full page (`src/providers/generation/prompts.ts`, line 71). The lines of the branch job that this finding cites are 110 and 111 now.

Open questions:

- A critical gap has two calls at the most. When its first call fails after the hedge started, no attempt is left. Is that the correct use of the second call, or must the hedge need a third?
- The type `deep` of Exa costs $12 for 1,000 requests and takes 4 to 15 seconds. `deep-lite` has the same price and takes about 4 seconds. The configuration states `deep` for the mode `deep`. The live API must show which type gives the better results for a gap.
- A configuration can map the mode `fast` of Parallel to `turbo`. The size of its excerpts is not stable (T021), so the documented configuration maps it to `fast`.
- The request to Parallel keeps one query and no `objective`. The two forms share 44% to 53% of their links, and no sample has a label of relevance. A change of `SearchRequest` needs a measurement with labels.
- A repetition is an exact text at two links. A copy with small changes is not a repetition for the policy. The independence group of the evidence domain (T040) covers that case.
- The adapter reads the rate limit of Exa from no header. The documentation states no header of a quota, so a scheduler must count the calls itself.
