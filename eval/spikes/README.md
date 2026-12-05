# Provider throughput spike

`provider-throughput.ts` measures the two hosted models of `spec.md` §14 item 1: Cerebras `qwen-3.8-27b` and TypeSafe Jev. The results are in `eval/reports/pre-m1-provider-throughput.md`.

## Requirements

- Bun 1.4.4 or later. The script has no package dependencies.
- `CEREBRAS_API_KEY` for the Qwen phases. `TYPESAFE_API_KEY` for the Jev phase.
- Optional: `CEREBRAS_BASE_URL` and `TYPESAFE_BASE_URL` replace the hosted endpoints. The tests use them with offline copies.

## Commands

Run the commands from the repository root.

1. Run all phases against the hosted endpoints: `bun run eval/spikes/provider-throughput.ts run`.
2. Run one phase: `bun run eval/spikes/provider-throughput.ts run --phases throughput`.
3. Write the report from the data file: `bun run eval/spikes/provider-throughput.ts report`.

Each `run` call adds its spend to the data file. The script stops before the total spend reaches the budget. A phase that runs again replaces its earlier result. The data file keeps the earlier result under `superseded`.

Each save writes a temporary file next to the data file and renames it over the data file. An interrupt during a write leaves the earlier file or the new file, and never a part of a write. A file that ends in `.tmp` next to the data file is the temporary file of a run that an interrupt stopped. You can delete that file.

The data file holds the ledger of the spend. A data file that is there and does not parse as JSON, or that is of another version, stops the `run` command and the `report` command with the message `STOPPED: The data file ... exists`. The command keeps that file and sends no request. Repair the file, or move it away to start a new ledger.

Two runs must not write the same data file at the same time. Each run keeps the whole data file in memory. Thus a save of one run removes the record of the other run. The script stops the second run with the message `STOPPED: another run ... writes this data file`. The lock file is in the temporary directory of the system and holds the process number of the run.

For a short trial run, lower the counts, for example `--per-level 16 --samples 4`.

## Phases

| Phase | What it measures | Requests at the default plan |
| --- | --- | --- |
| `capabilities` | Which reasoning options, structured output options and schema keywords the API accepts | 106 probes and 18 control probes |
| `quota` | How many tokens the account reserves for one request, and when it releases them | 31 measured requests, plus up to 50 poll requests per trial |
| `throughput` | Output validity and latency at 4, 16 and 32 streams | 64 requests per level, plus warm-up requests |
| `modes` | Reasoning effort omitted, `none`, `low`, `medium` and `high` on the extraction workload | 12 requests per effort |
| `roles` | Each reasoning effort and completion budget of `spec.md` §5.1 | 12 requests per row |
| `overload` | 32 streams with no client-side admission control, then the recovery of the token bucket | 256 requests |
| `jev` | Latency of classify, judge, relation, score and batch requests. The relation shape runs one request at a time. The other shapes also run on 4, 16 and 32 streams | 30 requests per shape, then 2 rounds per stream count |

Each run also records how late the event loop of the client runs, and the load average of the machine. The report shows both. A late event loop adds delay to each client time: time to first token, total time and Jev latency.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--phases LIST` | All phases | Comma-separated list of phases |
| `--data FILE` | `eval/reports/data/pre-m1-provider-throughput.json` | Data file |
| `--report FILE` | `eval/reports/pre-m1-provider-throughput.md` | Report file of the `report` command |
| `--budget-usd N` | `6` | Spend limit of all runs in the data file |
| `--no-admission` | Off | Disable the client-side admission control in all phases |
| `--per-level N` | `64` | Requests per concurrency level |
| `--samples N` | `12` | Requests per group in the `modes` and `roles` phases |
| `--overload-rounds N` | `8` | Rounds of 32 requests in the `overload` phase |
| `--jev-sequential N` | `30` | Sequential requests per shape |
| `--jev-rounds N` | `2` | Rounds per stream count in the `jev` phase |

## Quota account of Cerebras

The response headers report a limit of 150,000 tokens per minute for the account. The account reserves tokens for a request when it accepts the request. It releases the reservation when the response ends. The `quota` phase of 2026-11-27 gives these rules:

- The reservation is the prompt estimate plus the completion limit, up to 16,384. A request with `max_completion_tokens: 7000` reserves about 7,020 tokens. A limit of 40,961 reserves 16,429 tokens for a short prompt.
- Without `max_completion_tokens`, and with the limit `-1`, the reservation is also 16,384 plus the prompt estimate. The schema does not change this value.
- A request that the API rejects after admission keeps its reservation. One example is a schema with no object at the root. Another example is an unknown request field. Three such requests without a limit held 39,406 tokens at the first poll after the third answer. The account is full again about 18 seconds after the third answer. The account refills at about 2,490 tokens per second.
- The client-side token bucket in `lib/limits.ts` refills continuously. The provider shows its refill in steps.

Rules for the product:

1. Always send a small `max_completion_tokens`.
2. Validate the schema and the request fields on the client before you send a request.
3. When a 429 answer has the code `token_quota_exceeded`, wait for the number of seconds in the `retry-after` header. Then send the request again.

Each probe of the `capabilities` phase sends a completion limit. The three probes of the group "Completion limit omitted" send no limit and document this case.

The exit code is 0 for success, 1 for an error and 2 for a blocked run. A data file that the command cannot read is an error. A run is blocked when a credential is missing or when the provider does not serve the model.

## Checks

The tests use offline copies of the two APIs on `127.0.0.1`. They need no credential and spend nothing.

1. Typecheck: `./node_modules/.bin/tsc --noEmit -p eval/spikes/tsconfig.json`. `bun run typecheck` at the root also checks the files of this directory.
2. Tests: `bun test eval/spikes`.
