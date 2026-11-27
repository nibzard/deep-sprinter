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

Differences between the upstream `/v1` behavior and the Deep Sprinter contract, for T009 acceptance 4. The full table is in inventory section 6.10.

- `depth`: upstream accepts `quick`, `standard` and `deep`. The contract uses `quick` and `deep`.
- `optimizeFor`: upstream accepts `quality`, `latency`, `cost` and `balanced`. The contract uses `latency`, `balanced` and `quality`.
- Omitted `harness`: upstream selects `campaign_pulses`. The contract behavior is open (T009).
- Run status: upstream uses `running` and has no `partial`. The contract uses `researching`, `synthesizing`, `verifying` and `partial`.
- Event cursor: upstream uses a global event identifier. The contract uses a per-run `seq`. The `after` semantics stay the same: an exclusive lower bound.
- Event types: upstream stores lifecycle events only.
- Unknown `/v1` route: upstream returns 400. The local stub returns a plain 404.
- Problem `type`: upstream uses `https://durable-researcher.local/problems/<code>`, and the type of `bad_request` for 405. The local stub returns `about:blank`.
- Unknown request fields: the upstream validator ignores them. The upstream OpenAPI schema forbids them.
- List runs: upstream has `limit` from 1 to 100 and no cursor.
- Upstream has pause and resume actions and three read endpoints (`pulses`, `tasks`, `artifacts`). The contract table does not list them.
- Upstream has no `DELETE`, `/v1/capabilities`, `/sources` or `/stream`.
- A replayed create request restarts an inactive upstream run.
- Upstream enforces the time and cost budgets for campaigns only.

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
- The cleanup of an interrupted test runs `spikes/absurd-coordinator/testing/drop-database.ts` with Bun. It needs no `psql`. `testing/pg.test.ts` has four tests for the private database and its cleanup, so `bun run test` at the root runs 13 spike tests.
- `.github/workflows/ci.yml` starts a PostgreSQL 17 service and sets `TEST_DATABASE_URL`. The steps of the workflow passed in a local rehearsal in a clean checkout. GitHub Actions did not run the workflow on 2026-11-27.
- Bun 1.4.4 prints no line for a test that passes. The lines `N pass` and `N fail`, the line `Ran N tests across M files`, and the exit code show the result of a run. A check that needs a `(pass)` line fails for each passing run.
- The private database has `synchronous_commit` off, as the throwaway cluster has. A commit then returns without a wait for the write-ahead log on the disk. With the setting `on`, one terminal round came 1954 ms after the deadline on a loaded machine, and the limit is 1000 ms. In the same hour, a monitor of the host disk measured fsync waits of 1.9 to 5.1 seconds, and the statement log of the database container showed a commit of 2680 ms. In a private test container with a delay of 1500 ms on each flush of the log, the deadline scenario gave these results. Without the setting, the terminal round came 5053 to 9536 ms after the deadline in 3 rounds. With the setting, it came 17 to 113 ms after the deadline in 6 rounds. With the setting, the two spike test files passed on that server. [PostgreSQL: synchronous_commit](https://www.postgresql.org/docs/current/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT)
- Absurd stores the result of a handler after the commit of its last round. A test that reads the state of a task must wait for the exit of the process. The test of the coalesced completions read the state too early in 3 of 6 runs on the compose database. It now waits for the exit of the node. Its assertions did not change.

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
