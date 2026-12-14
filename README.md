<h1 align="center">Deep Sprinter</h1>

<p align="center">
  <strong>Deep research in about a minute.</strong><br>
  Many research branches run at the same time, findings stream to you as the evidence comes in,<br>
  and each run ends with one Markdown report that cites its sources and states what it could not verify.
</p>

<p align="center">
  <a href="https://github.com/nibzard/deep-sprinter/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/nibzard/deep-sprinter/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Runtime: Bun" src="https://img.shields.io/badge/runtime-Bun-black">
  <img alt="Inference: Cerebras" src="https://img.shields.io/badge/inference-Cerebras-f15a29">
  <img alt="Storage: PostgreSQL" src="https://img.shields.io/badge/storage-PostgreSQL-336791">
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#use-the-api">API</a> ·
  <a href="#documentation">Documentation</a>
</p>

<p align="center">
  <img src="docs/images/start.png" alt="The start screen of Deep Sprinter: a question field, the research mode Fast or Deep, the report writer, and the History button" width="860">
</p>

## Why Deep Sprinter is fast: Cerebras inference

A deep research run makes hundreds of model calls: it plans, writes queries, extracts claims from each page and writes the report. When each call takes many seconds, a run takes many minutes. Deep Sprinter runs its research model, Qwen 3.8 27B, on [Cerebras](https://www.cerebras.ai/) inference. Each call is then short, so the system can fan out wide and still finish inside a fixed time limit.

Our measurement on the live endpoint (2026-11-27, [full report](eval/reports/pre-m1-provider-throughput.md)):

| Streams at one time | Decode rate, median | Time to first token, median | Total time of one extraction call, median / p95 |
|---:|---:|---:|---:|
| 4 | 2,586 tokens/s | 279 ms | 575 / 710 ms |
| 16 | 2,531 tokens/s | 296 ms | 581 / 760 ms |
| 32 | 2,481 tokens/s | 349 ms | 626 / 933 ms |

The latency changes little from 4 to 32 parallel streams. Thus a **Fast** run can stop its evidence collection after 15 seconds and deliver its report in at most 60 seconds, for at most $0.35. A **Deep** run gets 120 seconds and at most $1.50. You can change each limit.

## Features

- **Parallel research.** A plan opens many search branches at the same time. Each branch searches, judges the results, reads the relevant pages in full and extracts claims that quote a passage.
- **Live findings.** Server-sent events stream the findings, the progress and the draft of the report to the browser while the run works.
- **Verified reports.** Each claim cites its source. Verification checks the claims of the report, and the report states the gaps in its coverage and the claims that it could not settle.
- **Durable runs.** Runs are tasks of [Absurd](https://github.com/earendil-works/absurd) on PostgreSQL. A run continues after a crash or a restart of a worker, and a client that reconnects gets each event one time.
- **Hard limits.** Each run has a limit of cost and a limit of time. The budget refuses a provider call that needs more money than the run has.
- **History.** The web client lists your previous runs. Select one to open its report again.
- **Fixture mode.** A worker with stored provider answers needs no key. Use it to try the system and to run the tests.
- **Optional frontier writer.** The writer mode `sota` writes the report with a model of Anthropic.
- **Local inference.** A local profile runs generation and decisions on a server on your machine.

## How it works

```mermaid
flowchart LR
  UI["Web client<br/>(Next.js)"] -- "REST + SSE" --> API["API<br/>(Bun)"]
  API <--> DB[("PostgreSQL<br/>runs · events · Absurd queues")]
  W["Workers<br/>(Absurd)"] <--> DB
  W --> C["Cerebras<br/>Qwen 3.8 27B<br/>plan · extract · write"]
  W --> S["Search<br/>Parallel · Exa"]
  W --> D["Decisions<br/>Jev · Perplexity"]
  W --> R["Page reader<br/>HTML · PDF"]
  W -.-> A["Anthropic<br/>optional SOTA writer"]
```

A run moves through four phases. The web client shows each one:

1. **Discovering.** A speculative search starts at once. The plan reads its first results and divides the question into branches and required questions.
2. **Investigating.** The branches search in parallel. A fast decision model judges each result, and the reader fetches the relevant pages. The research model extracts claims that quote the passages. Follow-up branches fill the gaps that have the most benefit for their cost.
3. **Checking evidence.** The run checks the claims against their sources and records the coverage of each required question.
4. **Writing the report.** The writer streams a draft. The final report is a persisted artifact with its sources, its caveats and the date of the research.

[`spec.md`](spec.md) has the full design.

## Quickstart

You need Git, Docker with the Compose plugin, and [Bun](https://bun.sh). This path uses the stored fixtures, so you need no provider key.

```bash
# 1. Configure environment variables
cp .env.example .env

# 2. Start the local PostgreSQL database
docker compose up -d

# 3. Install the dependencies of the root package and the web client
bun install --frozen-lockfile
bun install --frozen-lockfile --cwd web

# 4. Check the types and run the unit tests (optional)
bun run typecheck
bun run test

# 5. Apply the database migrations before you start the API or a worker
bun run db:migrate

# 6. Start the API, a worker with the stored fixtures, and the web client
bun run dev
```

The command prints the address of the web client. Open it and ask: _How do fast inference providers change the economics of deep research?_ The fixtures answer this question.

<details>
<summary><strong>Port 5433 is in use, or the tests cannot reach the database</strong></summary>

Compose reads `POSTGRES_PORT` from `.env` when it makes the container, so step 1 must come before step 2. The example selects port `5433`. `DATABASE_URL` and `TEST_DATABASE_URL` use the same port. When another server uses port `5433`, set a free port in the three variables before step 2. [Local database](docs/setup.md#local-database) has the details.

</details>

### Run with live providers

The live worker needs three keys: `CEREBRAS_API_KEY`, `PARALLEL_API_KEY`, and the key of the decision adapter (`TYPESAFE_API_KEY` for `jev`, the default). `EXA_API_KEY` is optional.

```bash
# Terminal 1: the API
bun run dev:api

# Terminal 2: a live worker that gets its keys from a password store through Varlock
bun run dev:worker:live

# Terminal 3: the web client
bun run --cwd web dev
```

With Varlock, the worker holds a placeholder in the place of each key, and the proxy puts the true key on the wire to the host of the provider. Without a password store, set the keys in `.env` and start the worker with `bun run dev:worker`. [The keys of the providers in a password store](docs/setup.md#the-keys-of-the-providers-in-a-password-store) has the details. [Start the three processes with one command](docs/setup.md#start-the-three-processes-with-one-command) has the options of the command of step 6.

## Use the API

The web client is optional. Each operation is in the OpenAPI document at `GET /v1/openapi.json`.

```bash
# Start a run
curl -X POST http://127.0.0.1:3001/v1/research-runs \
  -H "Authorization: Bearer $DEEP_SPRINTER_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"topic": "How have heat pump sales in Europe changed since 2020?", "depth": "quick"}'

# Follow its events as they occur
curl -N http://127.0.0.1:3001/v1/research-runs/<run-id>/stream \
  -H "Authorization: Bearer $DEEP_SPRINTER_API_KEY"

# Read the final report
curl http://127.0.0.1:3001/v1/research-runs/<run-id>/report \
  -H "Authorization: Bearer $DEEP_SPRINTER_API_KEY"
```

<details>
<summary><strong>All endpoints</strong></summary>

| Method and path | It does |
|---|---|
| `GET /v1/capabilities` | States the writer modes and the limits of the deployment. |
| `POST /v1/research-runs` | Starts a run. Send an `Idempotency-Key`. |
| `GET /v1/research-runs` | Lists your runs, from the newest. |
| `GET /v1/research-runs/{id}` | Gives the snapshot of a run: status, phase, findings, coverage and cost. |
| `GET /v1/research-runs/{id}/stream` | Streams the events. Reconnect with `Last-Event-ID` or `?after=`. |
| `GET /v1/research-runs/{id}/events` | Gives the events one page at a time. |
| `GET /v1/research-runs/{id}/sources` | Lists the sources of a run. |
| `GET /v1/research-runs/{id}/report` | Gives the report and its verification status. |
| `POST /v1/research-runs/{id}/actions/finalize` | Stops the research and writes the report now. |
| `POST /v1/research-runs/{id}/actions/cancel` | Cancels a run. |
| `DELETE /v1/research-runs/{id}` | Deletes a run and its data. |

</details>

## Configuration

`.env.example` has each variable with a comment. These are the variables that you set first:

| Variable | Default | It sets |
|---|---|---|
| `PROVIDER_MODE` | `live` | `live` calls the providers. `fixture` uses stored answers and needs no key. |
| `RESEARCH_PROVIDER`, `RESEARCH_MODEL` | `cerebras`, `qwen-3.8-27b` | The research model. |
| `DECISION_PROVIDER` | `jev` | The decision model: `jev`, `perplexity` or `systemone`. |
| `FRONTIER_MODEL` | none | A model of Anthropic for the writer mode `sota`. |
| `DEEP_SPRINTER_API_KEY` | none | The key of the API. Without a key, the API is open. |
| `RESEARCH_FAST_MAX_COST_USD`, `RESEARCH_DEEP_MAX_COST_USD` | `0.35`, `1.5` | The most that one run spends. |
| `INFERENCE_PROFILE` | `hosted` | `local` runs generation and decisions on a local server. |

[docs/configuration.md](docs/configuration.md) has the limits, the tuning, the frontier writer and the local profile.

## Documentation

| Page | It has |
|---|---|
| [Setup and local development](docs/setup.md) | The database, the migrations, the API, the worker, the keys and the web client. |
| [Configuration](docs/configuration.md) | The limits of a run, the tuning of a mode, the frontier writer and local inference. |
| [Operations](docs/operations.md) | The inspection of a run, deletion and the retention policy. |
| [Testing](docs/testing.md) | The test database, the integration tests and `bun run verify`. |
| [Evaluation](eval/README.md) | The benchmarks, the judges and the calibration of the decision models. |
| [Specification](spec.md) | The product and engineering specification. |
| [Learnings](learnings.md) | The measurements and the decisions that they support. |

<details>
<summary><strong>Repository layout</strong></summary>

```text
src/
  research/
    runs/          # Run lifecycle, modes, plans, capabilities (domain core)
    evidence/      # Claims, passages, snapshots, dossiers, finding cards (domain core)
    reports/       # Report drafts, verification status, final artifacts (domain core)
  service/         # ResearchService application boundary & public run event contracts
  providers/       # Search, research model, decision, executor & writer ports
  persistence/     # PostgreSQL repositories, event log & migrations
  worker/          # Shared Absurd durable worker pool entry point
  api/             # Bun HTTP adapter, OpenAPI & SSE stream
  operator/        # Inspect run traces, apply retention, or delete one run
web/               # Next.js + React + shadcn/ui + json-render client scaffold
eval/              # Evaluation suite & benchmark manifests (modegolden, DRACO, ResearchRubrics)
tests/             # Domain, API contract, architecture boundary & integration tests
scripts/           # Verify command of a tree (verify.sh), the check of the install of production (production-install.sh), the command that starts the three processes (dev.sh) and the session of the proxy of Varlock (proxy.sh)
```

</details>

## Contributing

1. Read [AGENTS.md](AGENTS.md) for the rules of the keys and of the environment.
2. Make your change with a test. For a bug fix, write a test that fails first.
3. Run `bun run verify`. It runs the install, the type check, the tests and the evaluation checks on a clean copy of the tree. [Testing](docs/testing.md#verify-command) has the details.

## Licensing & Attribution Notice

This project builds on architectural patterns and evaluation baselines from [`nibzard/durable-researcher`](https://github.com/nibzard/durable-researcher) (upstream fork `steel-experiments/durable-researcher`). Verifying upstream license and attribution obligations is tracked as a pre-Milestone-1 check before commercial redistribution or adding a `LICENSE` file.
