# Configuration

This page tells how to configure the limits, the tuning, the writers and the inference of a deployment. `.env.example` has each variable with a comment.

## Contents

- [Limit variables of a run](#limit-variables-of-a-run)
- [Tuning variables of a mode](#tuning-variables-of-a-mode)
- [The frontier writer](#the-frontier-writer)
- [Local inference](#local-inference)

## Limit variables of a run

The build of Milestone 1 enforces three limit variables for each mode, `fast` and `deep`. `<MODE>` is `FAST` or `DEEP` in the name of a variable:

- `RESEARCH_<MODE>_MAX_COST_USD` is the most that one run spends, in dollars.
- `RESEARCH_<MODE>_WALL_CLOCK_MS` is the time of one run, from its creation, in milliseconds.
- `RESEARCH_<MODE>_EVIDENCE_DEADLINE_MS` is the latest time at which the research of a run stops, in milliseconds from its creation.

The values in `.env.example` are the values of the presets. The six variables work in this way:

1. The API reads them at its start, from its environment. Set them in the environment of the API. The worker reads none of them, because each run has its limits in its configuration.
2. A cost is digits, with an optional decimal part. A duration is digits only, and it must be above 0. The wall clock of a mode is at most `86400000` (24 hours), because a run states the end of its wall clock as a date-time of the contract. A different value stops the API at its start. The message names the variable. For a wall clock that is above the largest value, the message also names the value and the largest value that passes: `Invalid RESEARCH_FAST_WALL_CLOCK_MS: "9007199254740991" is not an integer from 1 to 86400000.` An empty variable or a missing variable leaves the value of the preset.
3. `GET /v1/capabilities` publishes the limits in `limits.fast` and `limits.deep`.
4. The API seals the limits into each new run. A request can lower a limit with `harness.maxCostUsd`, `harness.maxWallClockMs` or `harness.researchDeadlineMs`. A request cannot raise a limit above the value of the deployment.
5. The worker enforces the limits of the run. The budget refuses a provider call that needs more spend than the run has left. The research stops at its deadline. A run with no final report at the end of its wall clock fails with the stop reason `deadline`. The worker compares the limits with the clock of its host. Keep the clocks of the hosts of the API and of the workers on one UTC time.

A run keeps a reserve for its report, and its research admits no work that needs this reserve. The reserve is the reservation of one call of the report writer and the charge of the checks of the report. Thus a cost limit has a least value, and admission refuses a lower limit with `limits_below_minimum`: $0.066 for a Fast run with the `default` writer, $0.133 for Fast with `sota`, $0.118 for Deep with `default` and $0.256 for Deep with `sota`. The two values with `sota` are for a frontier model whose price the build does not know. A model of the table in the section "The frontier writer" has its own least value. The reserve of the `default` writer is the largest call that its two writer variables permit, at the prices of the hosted research model: the context budget and 4,000 more input tokens, and the completion limit as output tokens. The reserve of the `sota` writer on a model of that table is the reservation of its call at the prices of the model. The reserve of the `sota` writer on a model of another price is an estimate of the preset. The reserve is an estimate: a report that cites many hundreds of sources has a citation index that the context budget does not count, and a call above the estimate gets the rest of the limit of the run as its only bound.

The other limit variables of `.env.example` are comments in this build, because no code reads them: the five in-flight caps `RESEARCH_MAX_ACTIVE_RUNS`, `RESEARCH_MAX_RESEARCH_MODEL_INFLIGHT`, `RESEARCH_MAX_SEARCH_INFLIGHT`, `RESEARCH_MAX_DECISION_INFLIGHT` and `RESEARCH_MAX_SYNTHESIS_INFLIGHT`, and the limit of spend for a day, `RESEARCH_ACCOUNT_DAILY_MAX_COST_USD`. A comment on each line names the round and the task that add the code. The same rule holds for `STEEL_API_KEY`: its line becomes active when its task adds the code that reads it. The worker and the API read `INFERENCE_PROFILE`, `DECISION_PROVIDER`, `DECISION_MODEL`, `TYPESAFE_API_KEY` and `PERPLEXITY_API_KEY` in this build. `INFERENCE_PROFILE`, `DECISION_PROVIDER`, `TYPESAFE_API_KEY` and `PERPLEXITY_API_KEY` are active lines. `DECISION_MODEL` is optional, so its line is a comment. The variables of the local profile are comments, because a deployment selects that profile. The next section has them.

## Tuning variables of a mode

A tuning value sets how a run of a mode does its work. It is not a limit. `<MODE>` is `FAST` or `DEEP`:

| Variable | Fast | Deep | Range | It sets |
|---|---:|---:|---|---|
| `RESEARCH_<MODE>_SYNTHESIS_VERIFICATION_MS` | 17000 | 40000 | 1 to 86400000 | The time that synthesis and verification get, in milliseconds. |
| `RESEARCH_<MODE>_EXTRACTION_PASSAGES` | 50 | 50 | 1 to 50 | The passages that one extraction reads, at the most. |
| `RESEARCH_<MODE>_EXTRACTION_CLAIMS` | 10 | 10 | 1 to 100 | The claims that one extraction states, at the most. |
| `RESEARCH_<MODE>_WRITER_CONTEXT_TOKENS` | 15000 | 50000 | 1 to 66666 | The input tokens of the evidence that the report writer reads, at the most. |
| `RESEARCH_<MODE>_WRITER_MAX_COMPLETION_TOKENS` | 12288 | 12288 | 1 to 32768 | The completion tokens of one call of the report writer, at the most. The reasoning tokens are completion tokens. |
| `RESEARCH_<MODE>_PLAN_MAX_BRANCHES` | 5 | 5 | 1 to 24 | The most branches that the plan of a run states. |
| `RESEARCH_<MODE>_PLAN_EVIDENCE_WAIT_MS` | 1500 | 3000 | 0 to 86400000 | The time for which the plan waits for the results of the first search of the run, in milliseconds. |
| `RESEARCH_<MODE>_FOLLOW_UP_COST_WEIGHT` | 35000 | 35000 | 0 to 86400000 | The milliseconds that one dollar of estimated cost adds to the denominator of the priority of a follow-up. |
| `RESEARCH_<MODE>_FOLLOW_UP_MIN_BENEFIT_PERCENT` | 20 | 20 | 0 to 100 | The least benefit, in percent, that admits a follow-up. |

The variables work in this way:

1. The API reads them at its start. It seals the values into each new run, as it does with the limits. The worker reads the values of the run, so a retry and a restart use the same values.
2. Each value is an integer in its range. A different value stops the API at its start, and the message names the variable: `Invalid RESEARCH_FAST_EXTRACTION_PASSAGES: "51" is not an integer from 1 to 50.` An empty variable or a missing variable leaves the value of the preset.
3. A tuning value changes no limit. `GET /v1/capabilities` does not publish it.
4. The window of synthesis and verification must leave time for the research in the wall clock. A window that leaves less than 3 seconds makes admission refuse each run of the mode with `limits_below_minimum`. When you increase `RESEARCH_<MODE>_SYNTHESIS_VERIFICATION_MS`, increase `RESEARCH_<MODE>_WALL_CLOCK_MS` also.
5. The plan states at most `RESEARCH_<MODE>_PLAN_MAX_BRANCHES` branches, and a branch has 1 to 4 queries. Each query is one search request of the run. A Fast run has 24 search requests: 8 branches with 3 queries each leave one for the speculative search and none for a follow-up. Deep opens one branch for each query of a branch of the plan, so its plan needs no more branches than 5.
6. The two writer variables set the spend that a run keeps for its report: `RESEARCH_<MODE>_WRITER_CONTEXT_TOKENS` with 4,000 more input tokens at the input price, and `RESEARCH_<MODE>_WRITER_MAX_COMPLETION_TOKENS` at the output price of the hosted research model. With the `sota` writer on a model of the section "The frontier writer", the input tokens are 1.5 times that count at the prices of that model. A larger value keeps more spend for the report, so the research admits less work and the least cost limit of the mode is higher.
7. The task of the plan starts with the speculative search of the run. It waits at most `RESEARCH_<MODE>_PLAN_EVIDENCE_WAIT_MS` for the results of that search. It then reads the question, and the title, the link and the start of the text of at most 10 results that the run has at that moment. The plan can then use the usual spelling or the usual name of the subject of the question. A value of 0 makes the plan read the question only. The wait delays the plan and the first branches of the run. In a measurement of 12 Fast runs, the call of the plan started 1.2 to 2.1 seconds after the creation of the run, and the plan ended at a median of 2.85 seconds. The 12 runs of the build without the wait started the call at 0.1 to 0.2 seconds and got the plan at a median of 1.45 seconds. A plan that read results is model output that a page can change. It keeps no query that has a link, an operator of a search engine, an address of this host, a mark of a block or a credential. Its objectives and its questions have no guard. The value of Deep has no measurement.
8. The two follow-up values are the `balanced` preference of the ranking of the follow-ups. The priority of a follow-up is `importance * uncertainty * novelty / (expected latency + cost weight * expected cost)`, and the run admits a follow-up when its benefit `importance * uncertainty * novelty` is at least the least benefit. `optimizeFor` of the request moves the two values: `latency` lets a cost weigh 3.5 times more and needs twice the benefit, and `quality` lets a cost weigh 80/35 as much and needs 60 percent of the benefit. No measurement supports a value other than those of the presets.

The worker limits the branches that a run has at one time. One worker process runs at most 8 tasks of branches at the same time (`WORKER_BRANCH_CONCURRENCY`), and the loop of a run gives a task to a branch only when a place is free. The intake of a Fast run sets a target of 4 to 8 branches, and the intake of a Deep run a target of 12 to 24. The first branches of a Fast run are at most 5, so each one has a place. A Deep run has no place for 4 to 16 of its first branches: they start when a branch ends, and each group needs its own time before the end of the research. For Deep mode, set `WORKER_BRANCH_CONCURRENCY` to 24 or more in the environment of each worker. More worker processes do not help one run, because the loop counts the open tasks of the run in the process that runs the run. No measurement of Deep mode exists in this build.

Measure before you change a value. `python3 -B -m eval.harness bench` runs a fixed set of questions and stores the cost, the latency and the score of each run, and `bun run ops:inspect-run <run-id>` shows the cost of one run, where it lost evidence, and each of its calls.

## The frontier writer

The writer mode `sota` writes the report on a frontier model of Anthropic (`src/providers/anthropic`). To offer the mode, set two variables in the environment of the API and of each worker:

- `FRONTIER_MODEL` is a model of the table below, for example `claude-sonnet-5-5`. The placeholder of `.env.example` and an empty value select no model. The deployment then offers the `default` writer only.
- `ANTHROPIC_API_KEY` is the key of the account of Anthropic.

`FRONTIER_PROVIDER` stays `anthropic`. A different provider, a model that the table does not name, and a model without its key stop the API and the worker at their start. The message names the variable. The profile `local` refuses a frontier model, because it is a hosted model. The web client shows the option `SOTA` when `GET /v1/capabilities` has `sotaAvailable true`.

The table states the prices that the provider published on 2026-11-03 for a prompt of 100K tokens or fewer. It also states the least cost limit of a run that selects the model: the reservation of one call of the writer, the minimum of the research and the reserve of the verification. The presets have the cost limits $0.35 for Fast and $1.50 for Deep.

| Model | Input, per million tokens | Output, per million tokens | Fast, at least | Deep, at least |
|---|---:|---:|---:|---:|
| `claude-haiku-5-5` | $0.10 | $0.50 | $0.037 | $0.061 |
| `claude-sonnet-5-5`, `claude-sonnet-5` | $2 | $10 | $0.208 | $0.331 |
| `claude-sonnet-4-6` | $3 | $15 | $0.298 | $0.474 |
| `claude-opus-5-5` | $4 | $20 | $0.388 | $0.616 |
| `claude-opus-5`, `claude-opus-4-8`, `claude-opus-4-7`, `claude-opus-4-6` | $5 | $25 | $0.478 | $0.759 |
| `claude-fable-5-2` | $8 | $40 | $0.748 | $1.186 |
| `claude-fable-5-1`, `claude-fable-5` | $10 | $50 | $0.928 | $1.471 |

A Fast run with a model that costs more than `claude-sonnet-4-6` needs a higher `RESEARCH_FAST_MAX_COST_USD`, or admission refuses the run with `limits_below_minimum`. When the provider changes a price, change `ANTHROPIC_MODEL_PRICES` in `src/research/runs/presets.ts`. The reservation of each call and the reserve of each run use that table.

The writer variables of the mode (the section "Tuning variables of a mode") set the reservation with the prices of the model: the context budget and 4,000 more input tokens, with 1.5 input tokens of the provider for each token of the context, and the completion limit as output tokens.

The build has these limits for the frontier writer:

1. The tests of the adapter use streams that a test writes. No measurement of the provider exists: the prices of the table, the form of the requests and the form of the answers come from its documentation.
2. No measurement of the adapter states the count of the tokens of the provider. The adapter estimates one token for two ASCII characters. The reservation of a call and the reserve of a run use that estimate.
3. A frontier model thinks before it writes, and the completion limit counts the tokens of its reasoning. The request states the effort `low` for Fast and `medium` for Deep. The writer of a Fast run has 13.6 seconds, and the writer of a Deep run has 32 seconds. A writer that stops with an error after it wrote text gives a partial report that stops where the writer stopped, with a mark that the text is not complete. A call that does not end in time does this, and a call that stops at the completion limit does this. When the writer wrote no text, the run gets the fallback report or a new attempt. Thus measure a model before you select it for a Fast run. `RESEARCH_<MODE>_SYNTHESIS_VERIFICATION_MS` (with `RESEARCH_<MODE>_WALL_CLOCK_MS`) gives the writer more time, and `RESEARCH_<MODE>_WRITER_MAX_COMPLETION_TOKENS` gives it more tokens.

## Local inference

The local profile runs generation and decisions on a server of this machine. One Splash process (`brew install incoai/tap/splash`) can serve both: it serves the OpenAI-compatible chat completions and the System One decisions on one port.

1. Start the server:

   ```bash
   splash serve --model mlx-community/Qwen4-35B-A3B-4bit --served-model-name jev-latest \
     --max-context 256K --max-memory 30G --kv-format int8 --max-concurrent-requests 2 --port 8123
   ```

2. Set the variables of the section "Local inference overrides" of `.env.example` in `.env`. The local profile needs no `CEREBRAS_API_KEY` and no `TYPESAFE_API_KEY`. Search still uses Parallel, so the worker needs `PARALLEL_API_KEY`.
3. Start the API and the worker as in the quickstart.

The rules of the profile:

- `INFERENCE_PROFILE=local` needs `RESEARCH_PROVIDER=openai-compatible` and `DECISION_PROVIDER=systemone`. A hosted adapter in that profile stops the worker and the API at their start. A `FRONTIER_MODEL` stops the API too, because each frontier writer of this build is hosted.
- In the profile `hosted`, each adapter can be local. For example, `DECISION_PROVIDER=systemone` with the hosted research model of Cerebras is valid.
- The fallback of the decisions, the report writer and the second judge use the research model. In the local profile, they stay on the local server.
- `DECISION_MODEL` must be the name of the served model. Splash states that name in each answer, and the calibration applies only to the model that an answer states. The calibration has the uncalibrated thresholds of Jev until a labeled decision set calibrates the local model (T068).
- The generation and the decisions of one worker process on one address share `LOCAL_RUNTIME_MAX_INFLIGHT` places (default 2). Set it to the `--max-concurrent-requests` of the server.
- A local call costs nothing in the usage of a run. The attempt ledger records its tokens.
- A local model is slower than the hosted model. On an Apple M5 Pro, Qwen4-35B-A3B decoded 40 to 93 tokens a second, and a plan took 18 s. Give each call and each run more time: `WORKER_CALL_BUDGET_MS`, `WORKER_BRANCH_CONCURRENCY`, `RESEARCH_FAST_WALL_CLOCK_MS` and `RESEARCH_DEEP_WALL_CLOCK_MS`. Give the report writer more time also: `RESEARCH_FAST_SYNTHESIS_VERIFICATION_MS` and `RESEARCH_DEEP_SYNTHESIS_VERIFICATION_MS`. `.env.example` has example values.
