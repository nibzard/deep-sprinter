# Evaluation

The evaluation harness proves the quality of Deep Sprinter on `modegolden`, DRACO and
ResearchRubrics. Report generation and grading are two separate stages. The grading stage
reads stored files only, and it makes no model call.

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

The coordinator and each adapter read one clock of the replay. The clock stays at
`FIXTURE_TIME_MS` (2026-11-27T12:00:00.000Z) by default. The option `--now EPOCH_MS` gives
another clock:

```sh
bun --no-env-file run eval/modegolden/generate.ts eval/out/modegolden/replay --now 1795824000000
```

Two services of the coordinator read the system clock: the two calls of
`createResearchService` in `src/worker/coordinator.ts` receive no `identity`. The time of
the freeze of a dossier and the last line of each report come from there. The replay
corrects this with a proxy of `Date`: `new Date()` without an argument gives the time of
the clock of the replay. `Date.now()` does not change. Without the proxy, only that time
differs between two replays. When the coordinator gives its clock to its two services, the
proxy has no effect, and it can go.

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
`python3 -B -m unittest discover -s eval/tests -v`. CI runs the same command.

## Dataset manifests

The manifests are in `manifests/`. A manifest pins the publisher, the revision, the file
and the SHA-256 digest of each dataset. It names each task by its identifier and its
zero-based row in the pinned file.

- `development-v1.json` pins the 12 development tasks: eight of DRACO and four of
  ResearchRubrics. Each task has a stored legacy report in the upstream checkout at the
  commit that the manifest names.
- `held-out-v1.json` pins the 20 held-out release tasks: 12 of DRACO and eight of
  ResearchRubrics. None of them is a development task.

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

## Commands

| Command | Stage | Purpose |
|---|---|---|
| `bun run modegolden` | Generation and grading | Replay the four cases two times and compare the replays and the scores |
| `bun --no-env-file run eval/modegolden/generate.ts OUTPUT_DIR [--now EPOCH_MS]` | Generation | Replay the four cases one time |
| `python3 -B -m eval.harness score-modegolden --reports DIR --output FILE` | Grading | Grade the saved reports of a replay with the answer key |
| `python3 -B -m eval.harness fetch-datasets [--cache DIR]` | Setup | Download the two pinned dataset files, or confirm the cache |
| `python3 -B -m eval.harness select-heldout --draco FILE --researchrubrics FILE --output FILE` | Setup | Write the held-out manifest from two pinned dataset files |
| `python3 -B -m eval.harness score-verdicts --benchmark B --dataset FILE --verdicts DIR --output FILE` | Grading | Score stored verdict files |

## Later tasks

- T031 adds the HTTP benchmark runner through `POST /v1/research-runs`. The runner selects
  the tasks of a manifest by identifier. It adds the batch, the budget and the resume rule
  of the legacy baseline on `harness/legacy.py`. Its proof of the legacy path uses a
  stand-in process.
- T043 adds the judge adapters, the cache of verdicts, and the `judge`, `score` and
  `report` commands for the benchmark results.
