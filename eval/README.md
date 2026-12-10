# Evaluation

The evaluation harness proves the quality of Deep Sprinter on `modegolden`, DRACO and
ResearchRubrics. Report generation and grading are two separate stages. The grading stage
reads the stored reports only. It makes no research run, and it makes a model call only for a
criterion without a stored verdict.

## Setup

Run each command from the repository root.

1. Install Bun and the dependencies of the repository with `bun install`.
1. Use Python 3.12 or later. The harness uses only the standard library of Python, so it
   needs no package.
1. Make a PostgreSQL server available for the replay of `modegolden`. The replay creates a
   private database and removes it at its end. It uses the server that `TEST_DATABASE_URL`
   names when that variable is set. Otherwise, it starts a private cluster, so the machine
   needs the PostgreSQL server binaries (for example `/usr/lib/postgresql/16/bin`). CI sets
   the variable to the PostgreSQL service of its job.

The replay makes zero paid calls. It stops with an error when a run has a paid call, when
a run has no attempt, or when an attempt is still pending at the end of a run.

## Modegolden

`modegolden` is a set of four questions with fixed inputs. A replay sends each question
through the product: the coordinator, the fixture adapters of `src/providers/fixture` and
the fallback report of `src/research/reports`. The fixture mode has no report writer, so
each run ends with a fallback report.

Run the complete check with `bun run modegolden`. The check replays the four cases two
times. The two replays must be identical, and their scores must equal
`modegolden/expected-scores.json`. The exit status is 0 when both hold and 1 when a
comparison fails. The exit status is 2 when the output directory holds an entry other than
`run-1` and `run-2`, because the check removes those two directories before a replay. The
output is in `eval/out/modegolden/run-1` and `run-2`. An argument gives another output
directory. CI runs the same command.

You can run the two stages on their own:

```sh
bun --no-env-file run eval/modegolden/generate.ts eval/out/modegolden/replay
python3 -B -m eval.harness score-modegolden \
  --reports eval/out/modegolden/replay \
  --output eval/out/modegolden/replay/scores.json
diff -u eval/modegolden/expected-scores.json eval/out/modegolden/replay/scores.json
```

### The four cases

The fixture set is `modegolden/fixtures.json`, in the shape of `FixtureSetSchema`. The
answer key is `modegolden/key.json`.

| Case | Kind | Intent | Stop reason | Expected answers | Expected confidence |
|---|---|---|---|---|---|
| `harbour-tide` | `insufficient_evidence` | lookup | `low_expected_value` | 2 | low |
| `alder-road-bridge` | `answerable` | extraction | `sufficient` | 1 | high |
| `northport-ferry-fares` | `ambiguous` | comparison | `sufficient` | 2 | medium |
| `riverside-market` | `answerable` | synthesis | `sufficient` | 5 | medium |

Each case has new content. No case comes from the upstream `modegolden` set. The second
expected answer of `harbour-tide` is the caveat that the fallback report writes for the
required question without an answer.

### Rules of the fixture set

The searches of the branches of one run execute together. Their order changes from one
replay to the next. The set keeps the replays identical with four rules:

1. Each search that finds a document puts the documents with claims on the first places and
   in the order of the set. Each search adds its sources to the evidence ledger when it
   ends, and the numbers of the citations follow that order.
1. A required question without an answer belongs to a branch whose searches find nothing.
   A branch links each claim that it extracts to each required question that it serves, so
   a branch that finds a document with a claim answers each of its questions.
1. No search of a case finds a document of another case.
1. The quote of each claim occurs in the snippet that a search returns.

The Bun tests in `modegolden/fixtures.test.ts` check these rules with the search adapter
of the product. `bun run test` runs them.

### Clock

The coordinator, the adapters and the services of the worker read one clock: the clock of
the replay. The replay gives that clock to the worker (`now` in `startWorker`). The worker
gives it to its coordinator, and the coordinator gives it to the services that write for a
run. The clock stays at `FIXTURE_TIME_MS` (2026-11-27T12:00:00.000Z) by default. The
option `--now EPOCH_MS` gives another clock:

```sh
bun --no-env-file run eval/modegolden/generate.ts eval/out/modegolden/replay --now 1795824000000
```

Each time in the files of a replay comes from that clock: the start and the end of each
call, the time of the freeze of the dossier, and the last line of each report. The replay
does not change `Date` or read the system clock for them. Two replays with one clock write
the same files.

### Output and scoring

Each case has three files:

- `<case>.md` holds the report.
- `<case>.usage.json` holds the status, the stop reason, the verification status of the
  report, the count of paid calls, and the usage of each call. The usage comes from the
  prices of the fixture adapters. It is no spend.
- `<case>.evidence.json` holds the counts of the frozen evidence ledger, the state of each
  required question, and a digest of the order of the sources and the claims.

The scorer matches an expected answer when the report contains it as a substring, without
regard to case. The fallback report states no confidence, so the scorer uses the expected
confidence, and it reports the stated confidence as absent. The confidence values are low
0.33, medium 0.66 and high 0.9. The Brier score of a case is the square of the difference
between that value and 1 when all answers match. It is the square of that value when one
answer does not match.

Run the tests of the Python harness with
`python3 -B -m unittest discover -s eval/tests -v`. CI runs the same command. One test of
the benchmark runner starts `bench/service.ts`. That test needs Bun and a PostgreSQL server,
as the replay does, and it does not run without them.

## Dataset manifests

The manifests are in `manifests/`. A manifest pins the publisher, the revision, the file
and the SHA-256 digest of each dataset. It names each task by its identifier and its
zero-based row in the pinned file.

- `development-v1.json` pins the 12 development tasks: eight of DRACO and four of
  ResearchRubrics. Each task has a stored legacy report in the upstream checkout at the
  commit that the manifest names.
- `held-out-v1.json` pins the 20 held-out release tasks: 12 of DRACO and eight of
  ResearchRubrics. None of them is a development task.
- `judge-pilot-v1.json` pins the 36 tasks of the pilot of the judge (T043): nine of DRACO and
  27 of ResearchRubrics. Each has a stored legacy report and stored verdicts of a paper judge of
  another family than the legacy agent. None of them is a held-out task.
- `stored-baseline-v1.json` pins the 168 tasks of the stored baseline with a recorded score:
  100 of DRACO and 68 of ResearchRubrics.

The dataset files, the verdict files, the stored reports and the upstream `modegolden`
tasks stay out of this repository.

### Get the datasets

`fetch-datasets` downloads each pinned file at the pinned revision. It checks the digest
before it stores the file. The cache is outside the repository:
`${XDG_CACHE_HOME:-~/.cache}/deep-sprinter/datasets`. An option gives another directory.

```sh
python3 -B -m eval.harness fetch-datasets --cache /tmp/deep-sprinter-datasets
```

The command prints the path of each file. The file of a benchmark is at
`<publisher with / replaced by __>/<revision>/<file>` in the cache.

### The held-out selection rule

The selection was made on 2026-12-01, before the first development baseline (T032) and
before any tuning. The rule reads identifiers and domain names only. It reads no score:

1. Exclude each identifier of the development manifest.
1. Group the tasks of each benchmark by their domain. Trim the name and fold its case.
1. Rank the groups, and rank the tasks of each group, by the SHA-256 digest of
   `seed:benchmark:kind:value`. The seed is `deep-sprinter-release-v1`. The kind is
   `stratum` for a group name and `task` for an identifier.
1. Take one task from each group in the rank order of the groups. Skip a group with no task
   left, and stop at 12 tasks for DRACO and eight for ResearchRubrics.

The DRACO tasks cover all ten domains. Two domains have two tasks. The ResearchRubrics
tasks come from eight of the ten domains. Each held-out task has a stored legacy report.

To confirm the manifest, write it again to a temporary file and compare the two files.
`select-heldout` also checks that each development entry names a task of the pinned file:

```sh
python3 -B -m eval.harness select-heldout \
  --draco /path/to/test.jsonl \
  --researchrubrics /path/to/processed_data.jsonl \
  --output /tmp/held-out-v1.json
cmp eval/manifests/held-out-v1.json /tmp/held-out-v1.json
```

## Scoring of a benchmark

`harness/scoring.py` holds the formulas of the upstream evaluator
(`docs/upstream-inventory.md`, section 7.2). A criterion without a verdict counts as not
met.

- ResearchRubrics: the weighted compliance is the sum of the weights of the criteria that
  are met over the sum of the positive weights. It is not clamped. The pass rate is the
  count of criteria that are met over the count of criteria.
- DRACO: the normalized score is the same ratio in the range from 0 to 1. A criterion with
  a negative weight counts as passed when the report does not meet it. Each of the four
  sections has its own normalized score.

`score-verdicts` scores stored verdict files. It reads one file `<task id>.jsonl` for each
task, and each line of the file is one verdict record with `criterion_id` and `met`:

```sh
python3 -B -m eval.harness score-verdicts --benchmark draco \
  --dataset /path/to/test.jsonl \
  --verdicts /path/to/upstream/eval/results/draco/claude-haiku-4-5-20251001 \
  --all-tasks --output /tmp/draco-haiku.json
```

Without `--all-tasks`, the command scores only the tasks of `--manifest`, which is the
development manifest by default. The dataset file must match the digest that the manifest
pins.

The command gives the same four totals as section 7.4 of the inventory: 0.6939 and 0.7300
for 100 DRACO tasks under Claude Haiku, 0.4714 and 0.5023 for 10 DRACO tasks under Gemini
3.1, 0.6069 and 0.5510 for 30 ResearchRubrics tasks under Gemini 2.5 Pro, and 0.4275 and
0.3954 for 68 ResearchRubrics tasks under GLM 5.1.

## The HTTP benchmark runner

`harness/runner.py` runs the tasks of a manifest through `POST /v1/research-runs`. It
follows spec.md §13.2 and §13.3. `modegolden` proves the behavior of the product. The runner
measures a candidate build on the tasks of the two benchmarks. The runs that it makes are
paid calls on the deployment that it names.

```sh
python3 -B -m eval.harness bench --api http://127.0.0.1:3001 \
  --retrieval "Parallel search, Exa as the complementary retrieval" \
  --condition search=parallel,exa
```

1. Run `fetch-datasets` before the batch. The batch reads the pinned dataset files from the
   cache (`--cache`), and it checks the digest of each file.
1. `--manifest` selects the tasks. The default is `manifests/development-v1.json`, with its
   12 tasks. `--limit` keeps only the first tasks of the manifest.
1. `--api` is the origin of the API. `--api-key-env` names the environment variable that
   holds the key of the API. The default is `DEEP_SPRINTER_API_KEY`. An empty variable gives
   an open API.
1. `--retrieval` states the retrieval conditions of the deployment. The batch records the
   text. `--condition NAME=VALUE` records one more condition of the batch. Repeat the option
   for each condition.
1. `--build` is the commit of the build under test, when the system runs from another tree
   than this harness. Without it, the record states the build of the work tree of the harness.
   See [The build record of a batch](#the-build-record-of-a-batch).
1. `--output` is a new directory for the batch. Without it, the batch gets a new directory
   under `eval/out/bench/`. The name of that directory is the identifier of the batch.
1. `--judge NAME` grades the stored reports after the research stage with that judge of
   `eval/judges.json`. `--pilot` states that the use of the judge is a measurement of a pilot.
   Without `--judge`, the batch ends after the research stage.
1. `--pause-s` is the number of seconds that a task waits before it starts, after the first
   tasks of the pool. The default is 0. A provider that limits the tokens of one minute can
   refuse calls at the end of a run that starts when the run before it ends. The baseline of
   2026-12-08 had 29 such refusals in its last four runs. A pause of 65 seconds lets the
   minute of the provider end before the next run starts. The record of the batch states the
   pause in `pause_seconds`.

The exit status is 0 when each task is complete, and 1 when work is unfinished. A task whose
grading is incomplete is unfinished work.

### The build record of a batch

Without `--build`, the build under test is the work tree of the harness. `build` in `run.json`
then states `source tree` with these members:

- `commit` is the commit of `HEAD`.
- `changes` is the count of the changes that are not committed. `dirty` is `true` when that
  count is above zero. A tree with no change gives `dirty false` and `changes 0`.
- `changes_sha256` identifies those changes. It is `null` when there is no change.

The digest is the SHA-256 of one record for each change. The records are sorted by the two
status letters of `git status`, then by the path. A record holds these parts:

1. The two status letters, a space, the path from the root of the work tree, and a NUL byte.
   The path of a rename is the new path. The earlier path and a NUL byte follow it.
1. When the path is a file, the SHA-256 digest of the bytes of the file in the work tree, as
   32 bytes. A deleted path is not a file, so it adds nothing.

Two trees with the same commit and with different bytes in a changed file give two digests.
The tests of `build_of` in `eval/tests/test_bench.py` state the records of each case.

The files of Looper (`to-do.json`, `to-do.schema.json` and `to-do.json.context/`) are not
changes. The files that Git ignores stay out, as they stay out of a commit.

With `--build`, `source` is `option`, `commit` is that commit, and the three other members
are `null`.

### Pages that hold the answers of the tasks

Some tasks of the development set have public answers. Other agents published the reports
that they wrote for the same DRACO tasks, one design document answers a task of
ResearchRubrics, and the dataset of ResearchRubrics is public. A run that finds such a page
did not find its evidence alone. A report of the baseline of 2026-12-08 cites one of these
pages as a source.

Start the worker of the deployment with the patterns of these pages before a batch. The
search of the worker refuses a result whose link matches one of them, and the start line of
the worker states the count in `refusedLinkPatterns`:

```sh
export SEARCH_REFUSED_LINK_PATTERNS='["Multi-Turn-Evaluation-of-DRAs","steel-dev/atlas","odere-pro/software-design-atlas","datasets/MO-AXO/researchrubrics","/evals/reports/"]'
```

The patterns are in `datasets.ANSWER_PAGE_PATTERNS`. A test states that this file has the
same value. When you add a pattern, change the two places.

The summary of a batch states how many reports cite such a page (`Leaked pages:`), because
a page that the patterns do not name can appear. The check reads the links of each stored
report, so it sees the pages that a report cites and not the pages that a run only examined.
A batch with a count above zero is not a measurement of the research alone.

`reports/report-evidence-2026-12-09.md` states the batch of 2026-12-09 that ran with the
refusal and the four batches before it: the scores, the cost and the count of the snapshots of
these pages in each batch. The records are in `reports/data/report-evidence-2026-12-09.json`.

### The research stage

The runner makes one run for each task. The body of the create request holds the prompt of
the task, and no other member of the dataset. Each task of a batch sends the same settings:

- `depth` is `quick` for the Fast research mode, and `deep` for the Deep mode (`--depth`).
- `optimizeFor` is `balanced`, `latency` or `quality` (`--optimize-for`). The default is
  `balanced`.
- `harness.type` is `massively_parallel`. `reportWriterMode` is `default` or `sota`
  (`--writer-mode`). The batch ends before its first run when the deployment has no SOTA
  writer. `--writer-mode sota` needs `--sota-writer-label`: the model that writes the reports.
  `/v1/capabilities` does not name the frontier writer, and a comparison needs the family of
  that writer.
- `maxCostUsd` and `maxWallClockMs` are the ceilings of the preset, or a lower value from
  `--max-cost-usd` and `--max-wall-clock-ms`. A higher value does not raise the ceiling. The
  service enforces these limits on each run.

The header `Idempotency-Key` of each create request is `bench-BATCH_ID-NN`. `NN` is the
position of the task in the manifest. The key changes with the batch, so a new batch never
gets the run of an earlier batch.

The runner reads the run and its events until the run ends (`--poll-interval-s` is the time
between two observations). Then it reads the persisted report with
`GET /v1/research-runs/ID/report` and stores the report. A task is `completed` only when its
report is not empty. The other statuses of a task are `partial`, `failed`, `cancelled`,
`timed_out` and `not_admitted`. Each one has a reason.

When the API states that it has no such run (`404 not_found`), the task is `cancelled` with
the reason `deleted`. The runner asks for no report then, and the reservation of the run
stays charged as not known.

When the create request gets no answer, or a problem with a status of 500 or above, the
task is `failed`. The service commits the run before it builds its answer, so a run can
exist with the idempotency key of the request. The runner does not know the identifier of
that run, so it cannot stop it. The limits of the run end it. For this reason, the
reservation of the run stays charged as not known, and the detail of the result states the
key. The reason is `transport` for a lost answer, and the code of the problem for a
problem. A problem with a status below 500 made no run, so nothing is charged.

`--concurrency` is the number of tasks that run at one time. The default is 4 for `bench`, and 6 for `bench-legacy`.

### Time limit and interrupt

`--timeout-s` is the time limit of the runner for one task. The default is the wall-clock
limit of the run plus 60 seconds, so that the service ends the run at its deadline.

The upstream runner leaves a child running after a timeout (section 7.7 of the inventory).
This runner does not copy that defect. At the time limit, the runner cancels the run with
`POST /v1/research-runs/ID/actions/cancel`. It waits until the API states a terminal status.
Then it reads the charge of the run, and then it writes the result. A timed-out task cannot
continue to spend after its result exists. When the API does not confirm the terminal status,
the task is `failed` with the reason `unreachable`. The limits of the run then end it.

Each request to the API has a limit of 15 seconds. The runner makes a request that fails at
most three times. When three observations of a run in a row get no answer, the runner stops
the run in the same way as on a time limit. The task is `failed` with the reason
`unreachable`, and the batch admits no new task, because each task would get the same
problem. The runner makes at most three cancel requests for one run, with two seconds
between two attempts.

An interrupt (Ctrl-C) stops each run in flight in the same way. The tasks that did not start
are `not_admitted`, and the grading stage does not run. An interrupt in the grading stage
ends that stage in the same way. The calls of the judge in flight end and keep their
verdicts. Each criterion without a verdict makes its task `incomplete` with the reason
`interrupted`. In the two cases, `summary.json` states the spend and the unfinished work.
`SIGTERM` and `kill -9` give the
runner no time to stop the runs. Each run then ends at the limits that the service enforces.
`tasks.json` and `budget.json` state the work that ended before that.

### Budget of a batch

The research stage and the grading stage share one budget. `--budget-usd` is its limit. The
default is 6.00 USD, the starting budget of a routine candidate run in spec.md §13.3.

- Before a task starts, the batch reserves `maxCostUsd` of its run. Each Fast run reserves up
  to 0.35 USD, and each Deep run reserves up to 1.50 USD.
- Before a call of the judge starts, the batch reserves the estimate of the judge for that
  call.
- A task waits while other work in flight holds a reservation, because that work can free
  budget. The batch admits no new task and no new grading call when no reservation is in
  flight and the available budget cannot cover the estimate. A task that is not admitted has
  the status `not_admitted` and the reason `budget`.
- When the run ends, its reservation becomes the charge that the `usage` of the run states.
  A charge that the API does not state stays charged at the value of its reservation. The
  summary reports that charge as "not known". The available budget never states more than
  what is left.

Each answer of a run states `usage` since T096. The runner reads `usage.estimatedCostUsd`
as the known charge. It reads `usage.pendingReservationCostUsd` and `usage.uncertainCostUsd`
as the part that is not known: the reservations of the calls in flight, and the reservations
of the calls that reached a provider and stated no charge. A build before T096 states no
`usage`. Each run then charges its whole reservation as a charge that is not known, so a
batch of 12 Fast runs reports 4.20 USD not known.

In the fixture mode, each call states its charge. A batch of the first two questions of
`modegolden` and one unknown question reports 0.009824 USD known and 0 USD not known:
0.004399, 0.003271 and 0.002154 USD for its three runs. `tests/test_bench_service.py` states
these charges. `TASK.usage.json` states `timings`, `coverage` and `usage` of the run at its
end.

### The grading stage

The grading stage is apart from the research stage. It reads the stored reports, and it makes
no request to the API of the research runs. `harness/grading.py` holds the stage and the port
`Judge`. `harness/judges.py` holds the adapters of the judges, and `eval/judges.json` is their
configuration. The stage makes at most four calls of the judge at one time. A call that fails,
or a verdict record that the stage cannot store, ends the grading of that task with the reason
`error`. The charge of the call stays in the result.

### The configuration of a judge

`eval/judges.json` pins each judge: its provider, its model, its endpoint, its settings, and
the SHA-256 digest of each file of its prompts. The record of a batch and each verdict record
state `judge_sha256`, the digest of that configuration. A change of the model, of a setting or
of a prompt gives a new digest. The prices, the count of the attempts and the limit of the
request are apart from the digest, because they change no verdict. The file also pins the
version of the scoring, `scoring-1`.

- The adapter `chat` sends the prompts of the upstream evaluators to a model of OpenAI with
  Structured Outputs. One call grades one criterion.
- The adapter `jev` sends one question `noul` for each criterion to Jev 1.14 of TypeSafe. The
  criterion is met when the probability is 0.5 or more.

Before a call, the batch reserves the estimate of the call. The adapter `chat` counts each byte
of the request as one token. That count is above the count of tokens of the provider, so the
estimate stays an upper bound. The judge refuses a report before any request when that count
is above the limit of the request.

### The cache of the verdicts

A verdict record is good for three things: the content of the report (`report_sha256`), the
version of the rubric (`rubric_sha256`) and the configuration of the judge (`judge_sha256`).
A later grading makes a call only for a criterion without a verdict for that key. In the
directory of a batch, the grading of an unchanged report costs nothing a second time. A new
prompt or a new model grades the reports again.

A task without a report is `not_graded`. A task with a criterion that has no verdict is
`incomplete`, with the reason `budget`, `error` or `interrupted`. A response of the judge that
does not parse is an error after three attempts. It is never a verdict `met=false`.
`score-verdicts` scores the directory `verdicts/BENCHMARK` of a batch.

### The judge of a routine run

A call of the judge is a paid call. `--pilot` states that the use of the judge is a measurement
of a pilot. Without `--pilot`, each command that names a judge refuses until the human check of
T045 passes. `human_check.status` in `eval/judges.json` is then `passed`.

`selected` in `eval/judges.json` names the two judges and the rule of the choice. The pilot of
T043 graded the 36 tasks of `judge-pilot-v1.json` with four judges.
`reports/m2-judge-pilot.md` states the measurements.

- `jev-1.14` is the routine judge.
- `jev-1.14` is the cross-family judge. Spec.md §13.3 requires a judge of another model family
  than the SOTA writer for a comparison with that writer, against self-preference. The SOTA
  writer is a frontier model of GPT or of Claude, so a judge of the family `gpt` or `claude`
  cannot grade that comparison.

### Output of a batch

Each batch has one output directory, and no two batches share it. `.gitignore` keeps
`eval/out/` out of the repository. The command prints the path of that directory when the
batch creates it. A batch that ends before that prints no path.

- `run.json` states the conditions of the batch: the build, the research mode, the depth, the
  writer mode, the limits, the retrieval conditions, the other conditions, the origin of the
  API with a digest of its OpenAPI document, the manifest with its digest, the tasks and the
  budget. The build is `commit`, `dirty`, `changes` and `changes_sha256`
  ([The build record of a batch](#the-build-record-of-a-batch)). `legacy_baseline` names the
  legacy baseline that pairs with the batch. `judge` states the judge of the last grading with
  the digest of its configuration. `judge_history` states each earlier judge of another
  configuration with its spend.
- `reports/BENCHMARK/TASK.md` is the report of a task. `TASK.usage.json` is its sidecar. It
  holds the identifier of the run, the idempotency key, the request, the status, the limits,
  the timings, the coverage, the `usage`, the stop and the latency. `TASK.progress.jsonl`
  holds each observation and each event of the run with its time.
- `tasks.json` holds the result of each task that ended. The runner writes the file after
  each task.
- `budget.json` holds the budget after each task that ended.
- `summary.json` holds the counts, the spend, the latency and the unfinished work. The
  command prints the same summary. `unfinished` has one entry for each task that is not
  complete, with its stage and its reason. A task that failed and a task whose grading is
  incomplete are two entries.
- `verdicts/BENCHMARK/TASK.jsonl` holds the verdict records of a task. The last record of a
  criterion is its verdict. Each record states the key of its verdict: the digest of the report,
  of the rubric and of the configuration of the judge.

The latency of a task is the time from its create request to the end of its run. The wait for
the budget of the batch is not a part of it. `summary.json` states the median and the 90th
percentile of the tasks that ended, and the time to the first finding. A task that timed out
is in neither: the time that it states is the limit of the runner. The time to the first
finding of a task ends at the observation at which the runner read its first event
`finding.upserted`. `TASK.usage.json` states that time, and the time from the creation of the
run to that event in the times of the API.

The HTTP batch has no `--resume`. An interrupted batch keeps its files, and its summary
states the work that is unfinished. A new batch in a new directory makes new runs.

### A local check without a paid call

`bench/service.ts` starts the `/v1` API and one worker in the fixture mode of `modegolden`,
on a private database and a free port of the loopback interface. The fixture providers make
no paid call. A prompt that is one of the questions of `modegolden/fixtures.json` gives a run
with a report. Each other prompt gives a run that ends without a report.

```sh
bun --no-env-file run eval/bench/service.ts --ready /tmp/bench-service.json
```

The service writes `{"origin", "pid"}` to the file of `--ready`. It stops at the end of its
standard input, when the file of `--stop FILE` comes into being, and at `SIGINT` or
`SIGTERM`. On each path it closes the worker and removes its database. `--owner PREFIX` is
the prefix of the resources of Looper. `--port N` is the port of the API. The service needs
Bun and a PostgreSQL server, as the replay does. `tests/test_bench_service.py` runs a batch
against this service.

## The calibration of a decision model

`calibration/perplexity` holds the calibration of the decision adapter `perplexity`: a set of 1,439
labeled decisions of the stored runs, two agent hands for each label, the rule that selects a cutoff
for each type of decision, and the tool that replays the set through the adapter of the build, in the
requests of the worker. `MEASURED_PERPLEXITY_CALIBRATION` in `src/providers/perplexity/contract.ts`
holds the cutoffs, and `tests/calibration.perplexity.test.ts` keeps them equal to the output of the
rule on the stored answers.

```sh
bun eval/calibration/perplexity/replay.ts --plan
bun eval/calibration/perplexity/calibrate.ts answers/pplx-decider-v1.2.pass-4.json
```

A replay of the set is a paid call. The calibration gives a cutoff for nine types of decision. A run in
the Fast mode keeps `jev`, because the limit of the rate of the provider makes the research slower. The
files of the set are not in the repository, because they hold the text of the live runs. The README of
the directory states the files, the types without a cutoff, the live runs and the command of the replay.

## The legacy baseline

The legacy baseline is the upstream harness in its own checkout at the pinned revision.
`harness/legacy.py` is its subprocess adapter. The adapter is independent code, and it
imports no upstream code. `run_legacy` runs one task of a dataset in a child process:

- The command is `bun run src/bench.ts` in the checkout. The arguments are `--topic`,
  `--output`, `--usage-output`, `--depth` and `--max-sources`. Only the prompt of the task
  goes to the legacy harness.
- The child receives the limit of time in `MAX_DURATION`. It receives the key of the browse
  cache in `BENCH_CACHE_KEY`. The caller gives that key, so each run can have its own key.
- The report is at `<directory>/<benchmark>/<task id>.md`. Its sidecars are `.usage.json`
  and `.meta.json`.
- The result states `completed`, `failed` or `timed_out`. It also states the time in
  seconds, the exit status, the error text and the files that the child wrote.

The adapter does not copy two defects of the upstream runner (sections 7.2 and 7.7 of the
inventory):

- On a timeout, the adapter stops the child with each process that the child started. The
  child runs in a session of its own.
- An exit with status 0 and no report is a failure.

`tests/legacy_stub.py` is a stand-in for the legacy harness. The tests of the adapter use
it, so they make no paid call.

### The batch of the legacy baseline

`bench-legacy` runs the tasks of a manifest through `run_legacy`. It has the output, the
budget and the grading stage of `bench`.

```sh
python3 -B -m eval.harness bench-legacy --checkout /path/to/upstream-checkout \
  --task-reserve-usd 0.35 \
  --retrieval "Parallel search, Exa as the complementary retrieval"
```

- `--checkout` is the upstream checkout at the pinned revision. The child runs in the root
  of that checkout. `--command` replaces the bridge of the checkout with a stand-in process,
  as a JSON list. Give one of the two options.
- The legacy harness states no cost. `--task-reserve-usd` is the amount that the batch
  reserves for one task. That amount stays charged as a charge that is not known.
- `--timeout-s` is the time limit of one task. The default is 900 seconds. The adapter stops
  a timed-out child before the batch writes its summary, its spend and its unfinished work.
  An interrupt (Ctrl-C) stops each child in flight in the same way. The adapter looks at the
  stop of the batch after each half second.
- The key of the browse cache is `PREFIX:BENCHMARK:TASK_ID`. `PREFIX` is the identifier of
  the batch, or `--cache-prefix`. Upstream used `BENCHMARK:TASK_ID`, so its cache stayed
  warm across runs. `--cache-condition` states the cache condition of the batch for its
  record. The default is `cold`. Each result states that condition too.
- `--resume` continues a batch in its output directory. A task is skipped only when its
  earlier result is complete, its report is not empty and its usage sidecar exists. That is
  the resume rule of the upstream runner. The second part keeps the cache key prefix of the
  first part. A reservation that was in flight when the earlier part ended is a charge that
  is not known.
- `--depth` and `--max-sources` go to each child as the arguments of the bridge. `--max-sources`
  is 10 by default. The other options are those that the two commands share: the manifest, the
  cache, `--limit`, `--output`, `--budget-usd`, `--concurrency`, `--retrieval`, `--condition`,
  `--build`, `--judge` and `--pilot`.

`run.json` states the baseline of the batch: its name, its harness, its entry `src/bench.ts`
and the commit of the manifest. Upstream measures the single agent loop, without `/v1`. The
record also states the checkout, the commit of its `HEAD` and whether that commit is the
commit of the manifest. A `bench` batch names the same baseline in `legacy_baseline`.

The tests of the batch use `tests/legacy_stub.py`. They prove the legacy path without the
upstream checkout and without a paid call.

## The results of a benchmark

Four commands read the reports and the verdicts of a batch. They make no research run. Three
of them make no model call: `score`, `report` and `agreement`. `reports/report-evidence-2026-12-09.md`
shows the output of `score` and `report` for five batches, with the noise of the measurement.

### `judge`

```sh
python3 -B -m eval.harness judge --batch DIR --judge NAME --pilot
python3 -B -m eval.harness judge --reports DIR --judge NAME --pilot [options]
```

`judge` grades stored reports with one judge of `eval/judges.json`. Give one of the two
sources:

- `--batch DIR` grades the reports in the directory of a batch of `bench` or of `bench-legacy`,
  in that directory. A verdict that is good for the report, the rubric and the judge stays, so
  the call grades only the criteria without one. The budget is that of the batch.
- `--reports DIR` reads a directory with the stored reports `<benchmark>/<task id>.md`. The
  command copies the reports into a new directory of a batch.

The options are these:

- `--judge NAME` is the judge. `--pilot` states that its use is a measurement of a pilot.
- `--manifest`, `--cache` and `--limit` give the tasks of the batch. `--condition NAME=VALUE`
  records one condition of the batch. `--build` is the commit of the build under test.
- `--writer-label` is the model that wrote the reports, for the record. `--writer-mode` is
  `sota` when a frontier model wrote the reports. `--name` is the name of the system that wrote
  the reports. The default is `stored`. `--retrieval` states the retrieval conditions of the
  runs that wrote the reports. The default is `not stated`.
- `--output` is a new directory for the batch. The default is a new directory under
  `eval/out/judged/`. `--budget-usd` is the budget of the grading calls. The default is 1.80
  USD. `--concurrency` is the number of tasks that grade at one time. The default is 4.

The options of the last two bullets go with `--reports` only. With `--batch`, the record of the
batch states them. The exit status is 0 when each task is graded, and 1 when work is unfinished.

### `score`

```sh
python3 -B -m eval.harness score --batch DIR --output FILE
```

`score` scores the verdict records of one judge in a batch. The two benchmarks stay apart.
`--judge NAME` names a judge when the record of the batch names none. `--manifest`, `--cache`
and `--limit` must give the tasks of that batch. A task with a criterion without a verdict is
in no score, and the counts state it. The result states the totals, the four sections of DRACO,
the spend and the latency of the grading.

### `report`

```sh
python3 -B -m eval.harness report --baseline FILE --candidate FILE --output FILE
```

`report` compares two results of `score`. `--baseline FILE` and `--candidate FILE` are the two
files. They must have one judge and one version of the scoring. For each benchmark, the result
states these:

- The score of each side and the change. The metric is the normalized score for DRACO and the
  weighted compliance for ResearchRubrics. The pass rate is apart.
- The per-task changes with the wins, the losses and the ties, on the tasks that the two sides
  graded.
- The four sections of DRACO.
- The counts of the tasks attempted, completed and graded on each side.
- The length of the reports. The result states the mean words of each side, the wins and the
  losses on each class of length (longer, shorter, equal), the coefficient of Pearson of the
  change with the logarithm of the ratio of the lengths, and the change at equal length. The
  result also states the range of the ratio of the lengths. When no report has about the length
  of the report of the baseline, the change at equal length is an extrapolation, and the lines
  state it.

A side with a SOTA writer needs a judge of another family than that writer, against
self-preference and a bias for long reports (spec.md §13.3). The command refuses a judge of the
same family. `--allow-same-family` compares, and the result states that the comparison is not
of another family.

### `agreement`

```sh
python3 -B -m eval.harness agreement --batch DIR --output FILE \
  --reference draco=claude-haiku-4-5-20251001=/path/to/verdicts
```

`agreement` measures the judge of a batch against reference judges.
`--reference BENCHMARK=NAME=DIR` names one reference judge: its benchmark, its name and its
directory with the verdict files `<task id>.jsonl`. Repeat the option for each reference. For
each reference, the result states these:

- The agreement of the verdicts on each criterion, and the kappa of Cohen. A record of the
  reference that states no verdict stays out.
- The regrade: the score of the judge against the recorded score of the reference, on the same
  tasks. `--tolerance` is the tolerance of that difference. The default is 0.03, three points.
  The recorded score counts a criterion without a verdict as not met. So the result states that
  regrade apart on the tasks where the reference states each verdict.

`--judge`, `--manifest`, `--cache` and `--limit` are those of `score`.

## Commands

| Command | Stage | Purpose |
|---|---|---|
| `bun run modegolden` | Generation and grading | Replay the four cases two times and compare the replays and the scores |
| `bun --no-env-file run eval/modegolden/generate.ts OUTPUT_DIR [--now EPOCH_MS]` | Generation | Replay the four cases one time |
| `bun --no-env-file run eval/bench/service.ts [--ready FILE]` | Setup | Start a local service in the fixture mode for a check of the runner |
| `python3 -B -m eval.harness score-modegolden --reports DIR --output FILE` | Grading | Grade the saved reports of a replay with the answer key |
| `python3 -B -m eval.harness fetch-datasets [--cache DIR]` | Setup | Download the two pinned dataset files, or confirm the cache |
| `python3 -B -m eval.harness select-heldout --draco FILE --researchrubrics FILE --output FILE` | Setup | Write the held-out manifest from two pinned dataset files |
| `python3 -B -m eval.harness score-verdicts --benchmark B --dataset FILE --verdicts DIR --output FILE` | Grading | Score stored verdict files |
| `python3 -B -m eval.harness bench --api ORIGIN --retrieval TEXT [options]` | Generation | Run the tasks of a manifest through `POST /v1/research-runs`, store their reports, and grade them with `--judge` |
| `python3 -B -m eval.harness bench-legacy --task-reserve-usd USD --retrieval TEXT [options]` | Generation | Run the tasks of a manifest in the legacy harness of a checkout, or in a stand-in process, and grade the reports with `--judge` |
| `python3 -B -m eval.harness judge (--batch DIR or --reports DIR) --judge NAME [--pilot] [options]` | Grading | Grade stored reports with one judge of `eval/judges.json`. Each verdict is good for the report, the rubric and the judge |
| `python3 -B -m eval.harness score --batch DIR --output FILE` | Grading | Score the verdict records of one judge in a batch. This stage makes no model call |
| `python3 -B -m eval.harness report --baseline FILE --candidate FILE --output FILE` | Grading | Compare two scores of one judge: the changes, the wins and the losses, the counts of tasks and the length of the reports |
| `python3 -B -m eval.harness agreement --batch DIR --reference BENCHMARK=NAME=DIR --output FILE` | Grading | Measure the agreement of the judge of a batch with reference judges, and the regrade against their recorded scores |

## Later tasks

- T031 added the HTTP benchmark runner (`harness/runner.py`) and the batch of the legacy
  baseline. The tests of both paths make no paid call: they use a stand-in of the API and a
  stand-in process.
- T032 and T033 run the first baselines with `bench`. The `usage` member of each run of
  `/v1` states its actual spend since T096.
- T043 adds the adapters of the judges, the cache of the verdicts, and the `judge`, `score`,
  `report` and `agreement` commands for the results of a benchmark. `eval/reports/m2-judge-pilot.md`
  states the pilot that chose the judge.
- T045 checks the judge against the labels of a human on a small sample. The routine use of the
  judge waits for that check.
