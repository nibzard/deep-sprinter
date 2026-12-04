# Acceptance of the Pre-Milestone-1 round

This record is the result of task T007. It accepts the Pre-Milestone-1 round of `spec.md` §14 on the evidence of 2026-11-27 and 2026-11-28. All times are in Coordinated Universal Time (UTC).

Task T004 amended this record on 2026-11-28. It updated open point 7 and the source entry of the T004 report. The cause is the repair of the summary of that report. The verdict and each figure stay as T007 wrote them.

Task T089 amended this record on 2026-11-30. It updated row 5 of the table of criterion 5 of T001 and rows 3, 5 and 7 of the table "Known limits and open points". The causes are the first runs of the workflow on GitHub Actions on 2026-11-29, the entries of T089 in `learnings.md` and the note on the license decision in `docs/upstream-inventory.md`. The verdict and each figure stay as T007 wrote them.

Task T089 amended this record again on 2026-12-03. It added a dated answer to open point 1, a dated statement in the two cells of open point 9, a dated sentence to the text of item 5, and the new line of the sentence of open point 10. The causes are the done tasks T093, T094, T100, T101 and T102, and the new line numbers of `learnings.md`. The verdict and each figure stay as T007 wrote them.

Task T089 amended this record again on 2026-12-04. It added a dated limit to row 5 of the table of criterion 5 of T001 and to open point 5, and a dated answer to open point 10. The causes are the milestone review of 2026-12-04, which found that the statement on the runs of 2026-11-27 has no limit, and the done task T095. The verdict and each figure stay as T007 wrote them.

## Verdict

The round passes. Each of the six acceptance items of T007 passes on the evidence in this record. No item is relaxed.

| Item | Acceptance | Result |
| --- | --- | --- |
| 1 | Cerebras Qwen structured output, stream throughput and Jev latency are benchmarked. The results are committed (T004). | Pass |
| 2 | The Absurd coordinator prototype passes forced process crashes (T005). | Pass |
| 3 | The upstream license and the attribution are verified and documented (T002). Task T003 owns the part of the operator, and no safe reuse is blocked. | Pass |
| 4 | `learnings.md` states which assumptions of `spec.md` the spikes confirmed or contradicted. | Pass |
| 5 | The setup checks of T001 pass. | Pass |
| 6 | This record is at `docs/acceptance/pre-m1.md`. | Pass |

`spec.md` §14 lists three steps before Milestone 1. Items 1, 2 and 3 are those steps. Items 4, 5 and 6 complete the record of the round.

The acceptance has limits. [Known limits and open points](#known-limits-and-open-points) lists them. Two of them need attention soon:

- `spec.md` needs eight changes. [Changes that `spec.md` needs](#changes-that-specmd-needs) lists them. This record changes no text of `spec.md`.
- The upstream maintainer gave no written confirmation of the license. The decision relies on a declaration in the upstream `README.md`.

## How the items were checked

The results of T001, T002, T004, T005, T006 and T099 are in the tree at revision `8f943b8def366d8d354d05ceb4b8386ed52f3243`. This file was added to that tree on 2026-11-28. Each section below names the committed evidence. Then it gives the check of 2026-11-28.

The checks ran on one Linux machine with Bun 1.4.4, Git 2.47.1, Docker 29.1.3 and Docker Compose 2.40.3. Each check used a clean checkout or a private database. No check called a hosted provider, so the checks spent nothing. The commands and the logs are in the research note `/notes/2026-11-28-t007-pre-m1-acceptance.md`.

## Item 1: provider benchmark

Task T004 measured the two hosted models on 2026-11-27, from 14:00 to 15:40 UTC. Three files hold the results:

- `eval/reports/pre-m1-provider-throughput.md` holds the results, the request settings and one row for each request.
- `eval/reports/data/pre-m1-provider-throughput.json` holds the raw data.
- `eval/spikes/provider-throughput.ts` is the script. `eval/spikes/README.md` has the commands.

### Structured output and stream throughput

The research model is Cerebras `qwen-3.8-27b`, with the `system_fingerprint` `fp_ff5ec369fa997e38c79b`. Each level sent 64 requests of the extraction workload. The requests used a strict schema for JSON (JavaScript Object Notation) output, with a stream. They used `reasoning_effort: "low"` and a completion limit of 1,536 tokens.

| Streams | Requests | Valid | Truncated | HTTP 429 | HTTP 5xx | First token p50 / p95 | Total p50 / p95 | Total p99 | Decode rate p50 | Requests per second |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4 | 64 | 64 | 0 | 0 | 0 | 279 / 396 | 575 / 710 | 772 | 2,586 | 6.8 |
| 16 | 64 | 64 | 0 | 0 | 0 | 296 / 457 | 581 / 760 | 790 | 2,531 | 23.3 |
| 32 | 64 | 64 | 0 | 0 | 0 | 349 / 555 | 626 / 933 | 963 | 2,481 | 41.0 |

Times are in milliseconds. The decode rate is in tokens per second. p50 is the median. p95 and p99 are the 95th and the 99th percentile. HTTP is the Hypertext Transfer Protocol. The columns "HTTP 429" and "HTTP 5xx" count the answers with the status 429 and with a status from 500.

Structured output is reliable under two conditions:

1. Send `reasoning_effort` on each call. Without the field, 3 of 12 extraction answers are valid and 9 stop at the token limit. The model then uses 91.1% of the completion budget for reasoning tokens. With `none`, `low` or `medium`, 12 of 12 answers are valid at 1,536 tokens. With `high`, 8 of 12 are valid at that limit.
2. Use the completion budget of the row for each task. The limits table of `spec.md` §5.1 has nine pairs of reasoning effort and completion budget. Each pair gave 12 valid answers of 12 with its own budget. The largest use was 5,547 of 8,192 tokens.

### Latency of TypeSafe Jev

The script calls the decision model `jev-latest`. The answers report the model `jev-1.14.0`. All 566 measured answers have HTTP 200 and a valid shape. Each entry is p50 / p95 in milliseconds.

| Request shape | One at a time | 4 streams | 16 streams | 32 streams |
| --- | --- | --- | --- | --- |
| Classify | 176 / 202 | 178 / 235 | 178 / 238 | 184 / 250 |
| Judge | 174 / 203 | 173 / 200 | 177 / 210 | 180 / 204 |
| Score | 181 / 202 | 167 / 180 | 179 / 199 | 185 / 218 |
| Relation | 176 / 194 | Not measured | Not measured | Not measured |
| Batch: classify, judge and score in one request | 181 / 210 | 178 / 199 | 177 / 207 | 186 / 223 |

A group has 30 requests one at a time. It has 8 requests on 4 streams, 32 requests on 16 streams and 64 requests on 32 streams. Over the 17 groups, p50 is 167 to 186 ms and p95 is 180 to 250 ms. At 32 streams, classify, judge and score reached 126 to 152 requests per second. Jev does not stream, so the time ends at the full response. The time includes the network path.

### Capacity and price of one account

- The response headers report a limit of 150,000 tokens per minute and 450 requests per minute. One extraction call uses about 1,120 tokens. The token limit permits about 134 extraction calls per minute.
- At admission, the account reserves the prompt estimate plus the completion limit, up to 16,384 tokens.
- A burst of 256 requests on 32 streams had no admission control. It got 140 answers with HTTP 200 and 116 answers with HTTP 429. A 429 answer asks for a wait of 59 or 60 seconds.
- The live prices on 2026-11-27 were $0.99 per million Qwen input tokens and $1.49 per million Qwen output tokens. Jev cost $0.042 per million input tokens.

### Cost

Neither provider reports an amount of money. The cost is the token usage that the providers report, multiplied by the published price. The ledger of the script shows $1.2676 of the budget of $6.00:

- 1,553 Qwen requests used 387,956 prompt tokens and 585,134 completion tokens. They cost $1.2559.
- 572 Jev requests used 278,963 input tokens. They cost $0.0117.

Some requests are outside the ledger. Their cost is below $0.59. The total spend is below $2.00.

### Check of 2026-11-28

1. A script read the raw data and computed the figures of this item again. Its 36 assertions pass.
2. The command `bun run eval/spikes/provider-throughput.ts report` in a clean checkout wrote the committed report again. The two files are identical. They have 1,881 lines.
3. The typecheck commands of the two spike directories pass: `./node_modules/.bin/tsc --noEmit -p eval/spikes/tsconfig.json` and the same command with `spikes/absurd-coordinator/tsconfig.json`.
4. The tests of `eval/spikes/provider-throughput.test.ts` use offline copies of the two APIs (application programming interfaces). They pass in `bun run test`.

### Limits of the measurement

- One client on one machine, one region and one account gave the results. Other accounts can have other limits.
- Each reasoning effort and each row of the limits table has 12 requests. Each level has 64 requests. Each schema keyword has one request.
- Prices and limits are those of 2026-11-27.

Result: item 1 passes.

## Item 2: coordinator prototype

Task T005 built a prototype of the coordinator of `spec.md` §7.1 under `spikes/absurd-coordinator/`. The prototype is not the product coordinator.

### What the prototype proves

The file `absurd-coordinator.test.ts` has nine tests with 294 expectations. The file `lib/invariants.ts` checks seven rules after each kill and at the end of each run:

- A result is applied only when it signaled while the run was active.
- Each applied result has exactly one apply effect.
- No completion is lost. The round of a generation reads each result that signaled that generation.
- The cursor passes no result without an apply.
- The generations form one chain.
- The run is terminal exactly once.
- A coordinator task waits at most `handover_every` times.

Seven scenarios kill the coordinator process with the signal `SIGKILL` at a forced point. Then each scenario starts a new process.

| Scenario | Forced point |
| --- | --- |
| 1 | Before the commit of a round that applies a result |
| 2 | After that commit and before the wait, then during the replay of a later invocation |
| 3 | Before the commit of the terminal round |
| 4 | After the commit of the terminal round |
| 5 | Before the commit of the continuation |
| 6 | After the commit of the continuation |
| 7 | Before the commit, while worker tasks sleep in Absurd |

In each scenario, every committed result applies exactly once, and the run reaches a terminal state.

Three parts of the protocol make this possible:

- **No lost completion.** The completion transaction holds a share lock on the run row. It stores the result and emits the event of the current wake generation in the same transaction. The coordinator round holds an exclusive lock on the same row. It applies each result above the cursor and stores the next generation in one transaction. A negative control without the two locks loses one signal. Only the deadline timer applies that result.
- **Bounded replay history.** After `handover_every` waits, a round starts the next coordinator task. The task and the change of the segment commit together. The key of the task is `coord:<run ID>:<segment>`, so a repeated start returns the same task.
- **Fence for a stale coordinator.** Each invocation of the coordinator takes a new epoch before its first round. It changes the epoch and renews its lease in one transaction. A round writes only when the run row still has the epoch of its invocation. A second process can take over a run while the first process stopped inside a transaction. The stopped invocation writes nothing after the take-over.

The file `testing/pg.test.ts` has four more tests for the private database of the test.

### Results

On 2026-11-27, 6 of 6 runs passed on a local PostgreSQL 16 cluster. 12 of 12 runs passed on the Compose database of the quickstart, with PostgreSQL 17.

| Check on 2026-11-28 | Tests | Expectations | Duration | Start |
| --- | --- | --- | --- | --- |
| `bun test spikes/absurd-coordinator`, on a throwaway cluster with PostgreSQL 16.15 | 13 pass, 0 fail | 323 | 23.4 s | 05:24:52 |
| The same command on a private Compose database with PostgreSQL 17.12, with `TEST_DATABASE_URL` | 13 pass, 0 fail | 325 | 23.9 s | About 05:27 |
| `bun test spikes/absurd-coordinator/absurd-coordinator.test.ts` on the same database | 9 pass, 0 fail | 294 | 22.6 s | About 05:27 |

The three runs gave these values. The claim timeout is 2 seconds and the poll interval is 0.1 second.

| Measurement | Cluster | Compose database | One test file | Range in the spike README |
| --- | --- | --- | --- | --- |
| Kill of the process to the first entry of the restarted process | 2,182 to 2,213 ms | 2,117 to 2,206 ms | 2,107 to 2,124 ms | 2.09 to 2.20 s on a local cluster, 2.10 to 2.22 s on the Compose database |
| The same, when the next coordinator task is pending after a continuation | 69 ms | 87 ms | 77 ms | 0.05 to 0.08 s, and 0.07 to 0.10 s |
| Terminal round after the deadline | 70 ms | 23 ms | 12 ms | 0.07 s, and 0.01 to 0.11 s |
| Rows that the last wake loads, in the styles `loop`, `single` and `bounded` | 74, 25 and 4 | 74, 25 and 4 | 74, 25 and 4 | 74, 25 and 4 |

The run has 25 results. The bounded style starts a new coordinator task after each 4 waits. It used 7 tasks and loaded 61 rows in total. The `loop` style loaded 950 rows in total, and the `single` style loaded 325.

The same two test files also passed in each run of `bun run verify` and of the plan check on that day. See [Item 5](#item-5-setup-checks).

### Warning of the package

The prototype uses `absurd-sdk` 0.5.1. Its README on npm says: "this is an early experiment and should not be used in production." [npm package](https://www.npmjs.com/package/absurd-sdk)

### What the spike does not cover

- Shared queues with runs of other coordinators.
- More than two processes for one run.
- A long run with many results, and the removal of old event rows.
- The cancellation of a coordinator task.

Result: item 2 passes.

## Item 3: upstream license and attribution

Tasks T002 and T003 cover the third step of `spec.md` §14. It says: "Resolve upstream `steel-experiments/durable-researcher` license and attribution obligations before commercial reuse."

### Evidence

Task T002 collected the evidence on 2026-11-27. The sources are in `/notes/deep-sprinter-licensing.md`. The section "Upstream licensing and attribution" of `learnings.md` links to that note.

- The upstream repository has one license statement. The `README.md` ends with `## License` and the word `MIT`. `MIT` is the name of the Massachusetts Institute of Technology (MIT) license. The statement has no license text, no copyright holder and no year.
- This statement is at revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`. No `LICENSE`, `COPYING` or `NOTICE` file exists on any of the 21 branches. The `package.json` has no `license` field. GitHub reports no license.
- `nibzard/durable-researcher` is a fork of `steel-experiments/durable-researcher`. Both repositories serve the same commit.
- The two datasets are under the MIT license at their publishers. DRACO (Deep Research Accuracy, Completeness and Objectivity) is from Perplexity. ResearchRubrics is from Scale AI.
- No file of this repository is identical to an upstream file, apart from four empty placeholder files.

Three drafts are in `docs/attribution/`. None of them is published: `license-draft.md`, `notice-draft.md` and `upstream-inquiry-draft.md`.

### Decision

The acceptance of T003 permits two paths. One path is a written confirmation from the upstream maintainer. The other path is an explicit decision to rely on the README declaration. The record of T003 takes the second path. An agent that acts in the name of the operator recorded the decision on 2026-11-27. The operator gave a written authorization for that day. The operator can overrule each point.

| Topic | Decision |
| --- | --- |
| License of the upstream material | MIT, as the upstream `README.md` declares at the revision above. |
| Commercial redistribution | Permitted under the terms of the MIT license. |
| Attribution text | Part 2 (variant B) of `docs/attribution/notice-draft.md`, then the full MIT license text. The text names both repositories and the revision. |
| Code, prompts, tests and the evaluator | A copy or an adaptation is permitted with that attribution. Independent code written from the behavior is preferred. |
| Stored outputs | Do not copy them into this repository: 208 verdict files, 211 reports, 5 usage sidecars and the 4 `modegolden` tasks. Read them in place, or run the unmodified upstream checkout outside the repository. |

The license of Deep Sprinter itself is a separate decision. Its default values are the MIT license, the year 2026 and `Deep Sprinter authors` (T088). The root `LICENSE` file, the `NOTICE` file and the final notice in `README.md` come in Milestone 4 (T083).

### Reuse that is safe for development now

Nothing blocks the reuse that T002 marked as safe:

- DRACO tasks and rubrics. Download them at revision `ce076749809027649ebd331bcb70f42bf720d387` and keep the `LICENSE` text.
- ResearchRubrics prompts and rubrics. Download them at revision `85de3115053d1453ed612caacf4a405edc1ad756` and keep the MIT notice.
- Reading the upstream code, documents, verdicts and reports as a reference.
- Running the unmodified upstream checkout outside this repository for local benchmarking.
- Writing independent code, tests and fixture tasks.
- Citing the published upstream scores.

The decision also permits a copy or an adaptation of code, prompts, tests and the evaluator with the attribution.

### What still needs the operator

Two points remain open. None of them blocks development reuse.

1. The inquiry to the upstream maintainer is not sent. The draft is `docs/attribution/upstream-inquiry-draft.md`. A written confirmation replaces the decision with written evidence.
2. The operator can overrule each point of the decision. Three events start a review:
   - The upstream repository adds a license file or names a holder.
   - The maintainer answers with other terms.
   - Deep Sprinter distributes upstream material outside the table above.

The risk that stays is known. A line in a `README.md` is a weaker record than a license file with a copyright line. The upstream owner can correct the declaration later.

### Check of 2026-11-28

- The section "Upstream licensing and attribution" of `learnings.md` exists, and it links to the licensing note. The note has the section "Operator decision (2026-11-27)". The record of T003 holds the decision and links to that section.
- The three drafts are in `docs/attribution/`.
- The tree has no root `LICENSE`, `NOTICE` or `COPYING` file. The directory `eval/` holds no stored output of the upstream repository.
- The checks of the sources are those of 2026-11-27. They were not repeated.

Result: item 3 passes.

## Item 4: assumptions of spec.md

Two sections of `learnings.md` list the assumptions that the spikes confirmed or showed as incomplete. Both sections are dated 2026-11-27. They are "Hosted provider measurement" and "Absurd coordinator spike". The two tables follow those lists.

### Confirmed assumptions

| Source | Assumption of `spec.md` | Evidence |
| --- | --- | --- |
| T004 | §5.1: the limits table gives a sufficient reasoning effort and completion budget for each task. | Each of the nine pairs gave 12 valid answers of 12. |
| T004 | §5.1: the model supports constrained JSON output. | A strict schema works, with and without a stream. |
| T004 | §7.2: the provider uses the requested maximum completion tokens for admission. | The account reserves the prompt estimate plus the completion limit. |
| T005 | §7.1: a parent task sleeps until an event or a deadline. | The coordinator wakes on the deadline without an event. |
| T005 | §7.1: Absurd has stable task keys. | A repeated `idempotencyKey` returns the first task. |
| T005 | §7.1: a restarted coordinator reconstructs its run from committed state. | The cursor and the wake generation are in PostgreSQL. |
| T005 | §7.1: durable execution is not exactly-once for external side effects. | A handler can run again after a crash. |

### Contradicted, incomplete or missing statements

| Source | Statement of `spec.md` | Result |
| --- | --- | --- |
| T004 | §5.1 names the reasoning efforts. It does not require `reasoning_effort` on each call. | Incomplete. Without the field, 9 of 12 extraction answers stop at the token limit. |
| T004 | §7.1 gives 32 research model calls in flight as an example. | Incomplete. One account permits about 134 extraction calls per minute. 32 calls in flight are above that capacity. |
| T004 | §12.2 uses illustrative Qwen rates of $0.50 and $1.00 per million tokens. | The live prices were 1.98 times and 1.49 times those rates. |
| T005 | §7.1 asks to coalesce worker-completion signals. | Incomplete. An Absurd event name holds one payload. A coalesced signal needs one event name for each wake. |
| T005 | §7.1 asks to bound the replay history "via periodic continuation/state checkpoints". | Contradicted in part. A state checkpoint does not bound the history. Only a continuation into a new task bounds it. |
| T005 | §7.1 asks for a transactional outbox where an enqueue and an application write cannot share a transaction. | Not needed for writes in PostgreSQL. `bindToConnection` puts the task spawn in the application transaction. |
| T005 | §7.1 has no fence for a coordinator that lost its lease. | Missing. `ctx.heartbeat()` does not check which worker holds the claim. |
| T005 | §7.1 does not state how a crash changes the attempts of a task. | Missing. Each crash uses one attempt. |

### Changes that `spec.md` needs

The measurements of T004 give the first three changes. The spike of T005 gives the other five.

| Section of `spec.md` | Change | Evidence |
| --- | --- | --- |
| §5.1 | Require `reasoning_effort` on each call. The provider does not reject a call without the field. The model then uses the effort `high` by default. | Without the field, 9 of 12 extraction answers stopped at the limit of 1,536 tokens. |
| §7.1 | The 32 research model calls in flight are above the capacity of one account. State the capacity of one account next to the cap. | The limit of 150,000 tokens per minute permits about 134 extraction calls per minute. |
| §12.2 | The live Qwen prices are 1.98 times and 1.49 times the illustrative rates. State the live rates as the measured values of 2026-11-27. | The live prices were $0.99 per million input tokens and $1.49 per million output tokens. §12.2 uses $0.50 and $1.00. |
| §7.1 | A coalesced completion signal needs one Absurd event name for each wake generation. An event name holds one payload. | The test of the coalesced completions. A second emit of an event name changes nothing. |
| §7.1 | A state checkpoint does not bound the replay history. Only a continuation into a new task bounds it. | 4 rows against 74 rows after 24 waits. Each claim loads all checkpoint rows of the task. |
| §7.1 | A coordinator that lost its lease needs an epoch fence. | `ctx.heartbeat()` does not check which worker holds the claim. |
| §7.1 | State how a crash changes the attempts. Each crash uses one attempt of the task. The claim timeout sets the recovery time. `fatalOnLeaseTimeout` stops the worker process by default. | About 2.1 to 2.2 seconds from a kill to the restarted process, with a claim timeout of 2 seconds. The default of `maxAttempts` is 5. |
| §7.1 | A transactional outbox is needed only for writes outside PostgreSQL. | `bindToConnection` puts a task spawn in the application transaction. |

No change relaxes a target, a budget or a release gate of `spec.md`.

### Check of 2026-11-28

- The two sections of `learnings.md` exist, and each has its list of confirmed and incomplete assumptions.
- The statements in the two tables agree with the report of T004 and with the spike README. They also agree with the test results.
- One sentence of the provider section has a limit. See open point 7.

Result: item 4 passes.

## Item 5: setup checks

Task T001 verified and repaired the quickstart of `README.md` on 2026-11-27. CI (continuous integration) is the workflow in `.github/workflows/ci.yml`. Each of the six acceptance criteria of T001 passes on 2026-11-28.

| Criterion of T001 | Check of 2026-11-28 | Result |
| --- | --- | --- |
| 1. Each quickstart step succeeds from a clean checkout. | The quickstart passed in a clean checkout of the 95 tracked files. The checkout had no `.env` and no `.git`. The directory `/usr/lib/postgresql` was hidden. The environment had only `PATH`, `HOME`, `LANG` and `LOOPER_RESOURCE_PREFIX`. So the run needed only Git, Docker with Compose and Bun. | Pass |
| 2. Two checkouts can start the compose database at the same time. | Two clean checkouts with different directory names started separate databases. The host ports were 32841 and 32842, on `127.0.0.1` only. Each checkout had its own container, data volume and network. | Pass |
| 3. `web` has the scripts and the lockfile, `web/lib` typechecks under `strict`, and the unit test is real. | `web/package.json` has the scripts `typecheck` and `test`. The file `web/bun.lock` exists. The file `web/tsconfig.json` has `strict: true`. Three changes made the test fail. They are a removed kind, an added kind and an added row in the card table of `spec.md` §2.2. The restored files passed. | Pass |
| 4. The root scripts run the web commands and extend, not replace, `typecheck` and `test`. | `package.json` has `tsc --noEmit && bun run --cwd web typecheck` and `bun test --path-ignore-patterns 'web/**' && bun run --cwd web test`. | Pass |
| 5. CI installs and runs the web commands. | The four steps of `.github/workflows/ci.yml` passed in the clean checkout. The environment had `TEST_DATABASE_URL` and no `.env`. GitHub Actions did not run the workflow on 2026-11-27 or on 2026-11-28. It ran the workflow for commit `3be909a` on 2026-11-29, and the run passed (run 46265286039). Update of 2026-12-04 (T089): the sentence about 2026-11-27 needs a limit. GitHub Actions ran the workflow for the bootstrap commit `0889907` on 2026-11-27 at 09:31:44 UTC, and the run passed (run 45974459889). No run existed for the line of this run before 2026-11-29. | Pass, with a limit |
| 6. The README lists the web setup step. | `README.md` lists `bun install --frozen-lockfile --cwd web` in step 3 of the quickstart and in the section "Web client". | Pass |

The quickstart gave these results in the clean checkout. It used one private Compose project with the name of the checkout directory, as in the quickstart.

| Step | Command | Result |
| --- | --- | --- |
| 1 | `docker compose up -d` | The database was ready on `127.0.0.1:32845`. |
| 2 | `cp .env.example .env` | `DATABASE_URL` and `TEST_DATABASE_URL` were set to that port, as `README.md` describes. |
| 3 | `bun install --frozen-lockfile`, then `bun install --frozen-lockfile --cwd web` | Exit status 0, with 22 packages and 26 packages. |
| 4 | `bun run typecheck` | Exit status 0. |
| 4 | `bun run test` | Exit status 0. 518 tests passed in 9 files, with 3,336 assertions. The 2 web tests passed. |
| 4 | `bun test`, in a second clean checkout | Exit status 0. 520 tests passed in 10 files, with 3,338 assertions. |
| 5 | `bun run dev:api` on the free port 52133 | The start-up line named `http://127.0.0.1:52133`. `GET /healthz` returned HTTP 200 and `{"ok":true,"service":"deep-sprinter"}`. The socket table showed the port on `127.0.0.1` only. |

For criterion 2, `docker compose down` in the first checkout stopped only its container. A third private database stayed ready. The command `docker compose down --volumes` removed the data volume. The PostgreSQL server on port 5432 of this machine belongs to another project. It stayed on.

Three more checks passed on the tree at the revision above, before this file was added:

| Command | Server | Exit status | Duration | Start |
| --- | --- | --- | --- | --- |
| `bun run verify` | Compose database | 0 | 49.6 s | 05:30:15 |
| `bun run verify` | Private cluster from `/usr/lib/postgresql/16/bin` | 0 | 47.1 s | 05:31:13 |
| The check script of the active plan of Looper | Clean copy with a Compose database | 0 | 57.2 s | 05:28:30 |

Each run of `bun run verify` reported `520 pass, 0 fail`. The plan check reported "the API listens on 127.0.0.1 only" and "verify passed". After each run of `bun run verify`, no container, no cluster, no process and no temporary directory of the run remained. The plan check left its work directory under `TMPDIR`. That directory was removed by hand. The runs changed no file of the tree.

Four defects of the setup are open. None of them fails a criterion of T001. See open point 9. Update of 2026-12-03 (T089): the four tasks are done, so the four defects are closed.

Result: item 5 passes.

## Item 6: this record

This record is at `docs/acceptance/pre-m1.md`. The directory `docs/acceptance/` was new on 2026-11-28. The file adds no code and no test. The command `bun run verify` and the check script of the active plan pass on the tree with this file.

Result: item 6 passes.

## Known limits and open points

None of these points fails an acceptance item.

| Limit or open point | Owner |
| --- | --- |
| 1. `spec.md` needs the eight changes above. This record changes no text of `spec.md`. | Open work of the round. Answered on 2026-12-03 (T089): T102 applied the eight changes to `spec.md` on 2026-11-28, and a second result of T102 added a tenth note on 2026-11-29. `spec.md` has ten dated notes. See the section "Spec notes of the Pre-Milestone-1 round" in `learnings.md`. |
| 2. The upstream maintainer gave no written confirmation of the license. The inquiry in `docs/attribution/upstream-inquiry-draft.md` is not sent. | T003. The operator can send the inquiry or overrule the decision. |
| 3. Some repository text still says that a reuse waits. In `learnings.md`, line 33 says "The treatment today is reference only". Line 81 says "The stored outputs wait for the operator". Line 82 says "also waits for the operator". In `docs/upstream-inventory.md`, section 2 is "Reuse waits for the license decision". The notice in `README.md` still says that the check is open. | T089 updated `learnings.md` and the inventory on 2026-11-30. Each file now states the decision of 2026-11-27. T083 replaces the notice in Milestone 4. |
| 4. The terms and the privacy rules of the hosted providers are not verified. Row "Commercial readiness" of `spec.md` §16 lists them. | T091, Milestone 4. |
| 5. GitHub Actions did not run the workflow on 2026-11-27 or on 2026-11-28. The steps passed only in a local rehearsal. | Answered on 2026-11-29 (T089): the workflow ran on GitHub Actions for commit `3be909a` and passed (run 46265286039). The run for `be78a5e` also passed (run 46265974798). Update of 2026-12-04 (T089): GitHub Actions ran the workflow one time before 2026-11-29, for the bootstrap commit `0889907` on 2026-11-27 at 09:31:44 UTC, and that run passed (run 45974459889). No run existed for the line of this run before 2026-11-29. The first cell keeps its text: it states the knowledge of 2026-11-28. |
| 6. The benchmark used one client, one region and one account. Its samples are small. | Limit of the measurement. |
| 7. Line 114 of `learnings.md` gives the Jev latency as 174 to 186 ms at p50 and 194 to 250 ms at p95. That range holds for one request at a time and for 16 and 32 streams. Two of the four groups on 4 streams are below that range: judge gave 173 / 200 and score gave 167 / 180. The tables and the raw data are correct. The summary of the T004 report gave the same range. T004 corrected the summary on 2026-11-28. The summary now gives the range of all 17 groups. It also gives the range without the groups on 4 streams. | T089 corrected the line of `learnings.md` on 2026-11-30. It now gives the range of all 17 groups and the range without the groups on 4 streams. T004 corrected the report on 2026-11-28. |
| 8. The coordinator spike does not cover four cases. See [What the spike does not cover](#what-the-spike-does-not-cover). The package `absurd-sdk` 0.5.1 is "an early experiment". | Milestone 3 covers shared workers and recovery tests. |
| 9. Four defects of the setup are open: `.env.example` has no line for `TEST_DATABASE_URL` (T093). A type error in a spike directory does not fail the root typecheck or CI (T094). Two tests of the private database can time out when the disk stalls (T100). The throwaway cluster does not start with a long socket path (T101). Update of 2026-12-03 (T089): the four defects are closed. | Each of the four tasks. They are done: T093, T094, T100 and T101. The tree of 2026-12-03 has the line of `TEST_DATABASE_URL` in `.env.example`, `spikes/**/*.ts` in the `include` of `tsconfig.json` and `bun run typecheck` in CI, `STALL_MS` of 60000 ms in `spikes/absurd-coordinator/testing/pg.ts`, and the option `unix_socket_directories=` in the same file. |
| 10. Line 179 of `learnings.md` says that Bun prints no line for a test that passes. That is true only when the variable `CLAUDECODE` has the value `1`. Update of 2026-12-03 (T089): the sentence is at line 232, in the section "Absurd coordinator spike" of `learnings.md`. Update of 2026-12-04 (T089): the sentence is at line 240. | T095. Answered on 2026-12-04 (T089): T095 is done since 2026-12-03. The bullet at that line states the condition: Bun 1.4.4 prints no line for a test that passes when `CLAUDECODE` has a true value, for example `CLAUDECODE=1`. Two statements of the first cell need a limit. The condition is each true value of `CLAUDECODE`, and not the value `1` only. The option `--only-failures` of `bun test` hides the lines of the tests that pass also. The [research note of T095](/notes/2026-11-28-t095-bun-test-output-and-sixth-plan.md) has the probes. |

## Sources

Read on 2026-11-28, unless a date is in the text.

- `spec.md`: §5.1, §7.1, §7.2, §12.2, §14 and §16.
- `eval/reports/pre-m1-provider-throughput.md`. SHA-256 (Secure Hash Algorithm, 256 bits) at the check: `36fd7a968b92435fde2348b1efcea08dba4cbb59dcd4b733f69c72ea31e95efb`. T004 changed line 12 of the report on 2026-11-28. The SHA-256 of the corrected report is `ce8ad667c19674a331e8c7af1398984dd7d45672634ef5538a561f7d456f5c4a`.
- `eval/reports/data/pre-m1-provider-throughput.json`. SHA-256: `42aaef255ac0f7be1a1f56195467dead077c6e5b68b0e8c3e15e7f06bfe93cb5`.
- `eval/spikes/README.md` and `eval/spikes/provider-throughput.ts`.
- `spikes/absurd-coordinator/README.md`, `absurd-coordinator.test.ts`, `lib/invariants.ts` and `testing/pg.test.ts`.
- `learnings.md`: the sections "Hosted provider measurement", "Absurd coordinator spike" and "Upstream licensing and attribution".
- `docs/upstream-inventory.md` and the three drafts in `docs/attribution/`.
- `README.md`, `package.json`, `web/package.json`, `web/tsconfig.json`, `web/lib/render-catalog.test.ts`, `docker-compose.yml`, `scripts/verify.sh` and `.github/workflows/ci.yml`.
- `/notes/deep-sprinter-provider-throughput.md`, `/notes/deep-sprinter-absurd.md`, `/notes/deep-sprinter-licensing.md` and `/notes/deep-sprinter-dev-setup.md`.
- The records of the tasks that this record names, in the backlog of Looper.
- `/notes/2026-11-28-t007-pre-m1-acceptance.md`: the research note of this acceptance, with the commands and the logs.
