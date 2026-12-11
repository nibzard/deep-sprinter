# Deep Sprinter (Durable Researcher)

Fast, massively parallel, durable web-grounded deep research system that streams emerging evidence-backed findings in real time and produces a single verified Markdown report.

See [spec.md](./spec.md) for the full product and engineering specification and [learnings.md](./learnings.md) for baseline notes.

## Repository Layout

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

## Quickstart

You need Git, Docker with the Compose plugin, and Bun. The `packageManager` member of `package.json` names the version of Bun, and CI installs that version. The root package holds the application programming interface (API) and the worker. The `web` package holds the web client.

```bash
# 1. Configure environment variables
cp .env.example .env

# 2. Start the local PostgreSQL database
docker compose up -d

# 3. Install the dependencies of the root package and the web client
bun install --frozen-lockfile
bun install --frozen-lockfile --cwd web

# Run all checks of steps 1 to 4 and of the evaluation on a copy of the tree (optional). See "Verify command".
bun run verify

# 4. Check the types and run the unit tests of the root package and the web client
bun run typecheck
bun run test

# 5. Apply the database migrations before you start the API or a worker
bun run db:migrate

# 6. Run the API or worker entry points
bun run dev:api
bun run dev:worker
```

Step 1 makes `.env` from `.env.example`, and step 2 must come after it. Compose reads `POSTGRES_PORT` from `.env` when it makes the container. The example selects port `5433`. `DATABASE_URL` and `TEST_DATABASE_URL` have that port and the same value, so `.env` needs no change. When another server on your machine uses port `5433`, set a free port in the three variables before step 2. See [Local database](#local-database). The tests of step 4 use `TEST_DATABASE_URL`, and your machine needs no PostgreSQL installation. The migrations of step 5 use `DATABASE_URL`. See [The database of the tests](#the-database-of-the-tests).

The API needs `DATABASE_URL` and the migrations of step 5. The file has a comment for the key of the API, `DEEP_SPRINTER_API_KEY`. Step 6 reads the mode of the worker, `PROVIDER_MODE`, from this file. See [Start the API and the worker without the web client](#start-the-api-and-the-worker-without-the-web-client).

The API listens on address `HOST` and port `PORT`. The defaults are `127.0.0.1` and `3001`, so only this machine can reach the API. The start-up log line names the address and the port. To let other machines reach the API, set `HOST` to an address of this machine, or to `0.0.0.0` to listen on each interface. Set `DEEP_SPRINTER_API_KEY` before you do this. Without a key, the API is open.

### Local database

`docker-compose.yml` starts one PostgreSQL database for each checkout.

- Compose names the project after the directory of the checkout. Each checkout gets its own container, network and data volume.
- The database listens on `127.0.0.1` only. `POSTGRES_PORT` in `.env` selects the host port, and `.env.example` selects port `5433`. Thus the quickstart also works when another PostgreSQL server uses port 5432.
- `POSTGRES_PORT`, `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` must have the same port. When another server uses port `5433`, set a free port in the three variables. Run `docker compose up -d` after the change. Compose recreates the container with that port and keeps the data.
- An empty `POSTGRES_PORT` lets Docker select a free host port, and `docker compose port postgres 5432` prints it. Then use that port in `DATABASE_URL` and in `TEST_DATABASE_URL`. The selected port can change when Docker recreates the container.
- Two checkouts with different directory names can run at the same time. The second checkout must use another port in the three variables of its `.env` file. If both directories have the same name, set `COMPOSE_PROJECT_NAME` to a different value in the `.env` file of one checkout.

Stop only the database of your checkout. Run these commands from the directory of that checkout.

```bash
docker compose down             # stops the container and keeps the data volume
docker compose down --volumes   # also deletes the data volume
```

Do not stop a PostgreSQL service or a container that you did not start from this file.

### Database migrations

`bun run db:migrate` applies the migrations of `src/persistence/migrations` to the database of `DATABASE_URL`. Run it before you start the API and before each worker starts. Run it again after you get a change that adds a migration.

The command is safe to repeat, and it starts from an empty database:

- Each migration is one SQL file. `0001_initial_schema.sql` makes the tables of the application. `0002_absurd_0.5.1.sql` makes the schema of Absurd 0.5.1. It is a byte-for-byte copy of `spikes/absurd-coordinator/schema/absurd-0.5.1.sql`.
- The table `schema_migrations` keeps the identifier and the checksum of each migration that the database applied. The command applies a migration once. This is necessary for the schema of Absurd: it fails when it runs a second time.
- One run is one transaction. The database has each migration of the run or none of them. Two commands that start at the same time apply each migration once.
- The command stops with an error when a migration that the database applied has another checksum, or when the database has a migration that this checkout does not have.
- After the migrations, `select absurd.get_schema_version()` returns `0.5.1`.
- The first start of a worker on a database makes the five queues of Absurd in that database. Thus `bun run db:migrate` runs before the first worker: the queues need the schema of `0002_absurd_0.5.1.sql`.

### Start the API and the worker without the web client

The web client is not necessary to use the API. The API needs `DATABASE_URL` and the migrations. Without `DATABASE_URL`, the API does not start, and its message names the variable. When the database lacks a migration, the API does not start, and its message asks for `bun run db:migrate`.

The API reads its key from `DEEP_SPRINTER_API_KEY`:

- Without a key, the API is open, and each caller is the owner `default`.
- With `NODE_ENV=production`, a missing key gives `401` for each request.
- A client sends the key in the header `Authorization: Bearer <key>`. A client must not send the key in the query string: the API answers `401`.

The API and the web client proxy bound the size of each request body with `API_MAX_REQUEST_BODY_BYTES`:

- The default is `1048576` bytes (1 MiB), which accepts every valid request of the contract. The highest configurable value is `16777216` bytes (16 MiB).
- A request whose body exceeds the limit receives `413` with `Content-Type: application/problem+json` and type `https://durable-researcher.local/problems/payload_too_large`. Both the API and the web client proxy reject oversized requests before reading the full body into memory.
- A value that is not valid stops the API at its start, and the message names the variable.

Two optional variables bound what one owner of the API can do. The API reads them at its start. A value that is not valid stops the start, and the message names the variable:

- `RESEARCH_OWNER_MAX_ACTIVE_RUNS` is the maximum number of active runs of one owner. A request that makes one more run receives `429 too_many_requests` with a `Retry-After` header. A request that repeats a run with the same `Idempotency-Key` is admitted.
- `API_OWNER_RATE_LIMIT_PER_MINUTE` is the maximum number of authenticated requests of one owner in one minute. A request above the limit receives `429 too_many_requests`, and `Retry-After` states the seconds to wait.

Each caller that sends the key is the same owner. See [Retention and deletion](#retention-and-deletion) for the variables that state how long a run and a captured content stay.

`bun run dev:worker` reads `PROVIDER_MODE`:

- `PROVIDER_MODE=live` is the value in `.env.example`. In the live mode, the worker makes the Cerebras adapter, the Parallel adapter and the decision adapter that `DECISION_PROVIDER` names. The worker does not start without `CEREBRAS_API_KEY`, `PARALLEL_API_KEY` and the key of that decision adapter. Without the first key, it prints `The worker did not start. ProviderError: CEREBRAS_API_KEY is not set. The live mode of the worker needs the key of the cerebras provider.` and it ends with the status 1. With the three keys, the worker starts, and its start-up log line is `The worker started in the live mode. Search adapters: parallel.` With `FRONTIER_MODEL`, the worker makes the frontier writer too, and it needs `ANTHROPIC_API_KEY` (the section "The frontier writer").
- The live mode also reads pages in full. After each search, the decision provider judges the results, and each branch reads in full the pages of the results that it judged relevant with certainty. The reader makes a direct request to the public page, it respects the file of robots of each host, converts HTML (at most 2 MB) to Markdown with [Defuddle](https://github.com/kepano/defuddle), and extracts text from documents of PDF (at most 10 MB) with [unpdf](https://github.com/unjs/unpdf) in a pool of threads. A scanned PDF without text, a file above its size limit, and a page that refuses a client that is not a browser stay excerpts. A branch keeps at most three pages for one search and eight pages in all, and it waits at most 1.5 seconds for them. The reader needs no key. Its code is in `src/providers/direct`, and `spec.md` §4.4 states its rules. The mode `fixture` has no reader of pages.
- `DECISION_PROVIDER` selects the adapter of the decisions. The worker and the API read it. `jev` is the hosted adapter of TypeSafe. This build also makes `perplexity`, the hosted adapter of the Perplexity Decisions API (the bullet below), and `systemone`, a local server of the same protocol (the section "Local inference"). A different value stops the worker and the API at their start, and the message names the value.
- `DECISION_MODEL` is optional. Without it, the adapter requests the model of its configuration: `jev-latest` for `jev` and `pplx-decider-v1.2` for `perplexity`. The API seals the model into the calibration of each new run, and the worker makes one decision provider of that adapter for each calibration of its runs. The placeholder `<deployment-selected-model-id>` and an empty value select no model.
- `DECISION_PROVIDER=perplexity` makes the adapter of the Perplexity Decisions API. It needs `PERPLEXITY_API_KEY`, and it does not read `TYPESAFE_API_KEY`. Without `DECISION_MODEL`, the adapter requests `pplx-decider-v1.2`. A different name stops the worker and the API at their start: an alias can move to a newer model, and this build knows the price and the calibration of `pplx-decider-v1.2` only. The adapter sends the text of each decision to Perplexity, and it makes no search of the web. Perplexity admits 10 requests a second for one organization. The worker sends at most that number in each second, and a request above that number waits.
- **The calibration of `perplexity` gives a cutoff for nine types of decision, and a run in the Fast mode keeps `jev`.** A labeled set of 1,439 decisions supports the cutoffs. `answer_relevance` has no cutoff, so the research model checks each pivotal claim. The provider admits 10 requests a second, and the stage of the research of a run in the Fast mode sends about 30 requests at one time. The limiter holds the last ones for 2.8 seconds, and a branch can lose its claims at its deadline. In the live runs of 2026-12-10 on one topic, the decider examined 45 sources against 59 with Jev, and one branch of six failed in one of two runs. So do not select `perplexity` for a run in the Fast mode. The rule, the replay and the measurements are in `eval/calibration/perplexity`. The files of the set are not in the repository, because they hold the text of the live runs, and the README of that directory states them.
- When the decision adapter does not answer, or when a judgment is not certain, the worker can ask the research model of the run. Each call of that fallback needs a reservation of the budget. In this build, the worker makes no reservation, so the fallback uses its rules only. T049 (round m3) adds the reservations.
- `PROVIDER_MODE=fixture` starts the worker without a key. Use this mode for development and tests only. The worker refuses `fixture` when `NODE_ENV` is `production`. The start-up log line of the worker has this label: `FIXTURE MODE: stored test fixtures, not live providers`.
- The first start of a worker on a database makes the five queues of Absurd. `bun run db:migrate` must run before it.
- With Varlock, `bun run dev:worker:live` gets the keys from a password store, and the worker holds no key. See [The keys of the providers in a password store](#the-keys-of-the-providers-in-a-password-store).

For development with the stored fixtures, start the API in one terminal and a worker in a second terminal. A variable of the command line has priority over the `.env` file. To use a free port, set `PORT` to `0`. The start-up log line of the API then names the port.

```bash
# Terminal 1: the API with a key
DEEP_SPRINTER_API_KEY=<key> PORT=0 bun run dev:api

# Terminal 2: one worker with the stored fixtures
PROVIDER_MODE=fixture bun run dev:worker

# A client of the API: it sends the key in the header
curl -H "Authorization: Bearer <key>" http://127.0.0.1:<port>/v1/capabilities
```

`GET /v1/capabilities` names the writer modes of the deployment. The API offers the mode `sota` only when the deployment has a frontier writer. With `.env.example` as `.env`, the response has `sotaAvailable false` and `writerModes ["default"]`, and a request with `reportWriterMode "sota"` gets `400 harness_unavailable` with the modes that are available. To offer `sota`, set `FRONTIER_MODEL` to a model of Anthropic and set `ANTHROPIC_API_KEY`. The section "The frontier writer" has the details.

A run that a client creates starts at once: the API puts the first task of the run in the queue of the coordinator, and the worker starts the research in less than a second.

A proxy or a load balancer in front of the API must not buffer `text/event-stream`. `X-Accel-Buffering: no` is the switch of nginx, and the API sends this header with each stream. The proxy must also have a timeout of inactivity above 5 seconds, because the API sends a heartbeat after 5 seconds without an event.

### The keys of the providers in a password store

The live worker needs the keys of Cerebras and Parallel, and the key of its decision adapter: TypeSafe for `jev`, Perplexity for `perplexity`. A process that holds a key can write the key to a log, to a file or to the database. When the machine has a password store, keep the keys out of `.env` and start the worker with the command below. The worker then holds no key.

```bash
bun run dev:worker:live
```

- The command is `bash scripts/proxy.sh bun run src/worker/index.ts`. The script starts the command in a session of the credential proxy of [Varlock](https://varlock.dev). `.env.schema` declares the variables of the environment for Varlock.
- Varlock gets each key from the password store of the machine: `dotfiles/api-keys/cerebras`, `dotfiles/api-keys/typesafe`, `dotfiles/api-keys/parallel` and `dotfiles/api-keys/perplexity` in GNU Pass.
- The worker gets a placeholder in the place of each key. The proxy puts the true key on the wire, and only to the host of the provider: `api.cerebras.ai`, `api.typesafe.ai`, `api.parallel.ai` and `api.perplexity.ai`.
- A variable of the environment has priority over the store: the proxy puts that value on the wire. Thus the script removes the variables of the keys from the environment before the session starts. Then `.env` or the store gives each value.
- Another command that needs a key starts in the same way: `bash scripts/proxy.sh <command>`. The command must send its requests with a client that reads `HTTPS_PROXY`, as `fetch` of Bun does.
- The machine needs Varlock, GNU Pass and a GPG key for the store. `varlock install-plugin @varlock/pass-plugin@1.0.4` puts the plugin of Pass into the cache of Varlock before the first start.
- Each start leaves a record of the session under `~/.config/varlock/proxy/sessions`. `varlock proxy prune` removes the records of the sessions that ended.
- A machine without the store can set the keys in `.env` and start the worker with `bun run dev:worker`.
- The proxy stops an accidental exposure of a key. It does not stop a process that reads the password store on the same machine.

### Retention and deletion

A run holds its events, sources and captures, evidence, artifacts, drafts, tasks, provider attempts and successful responses, and the coordinator's research decisions. The database removes these records when the run is deleted.

```sh
bun run ops:inspect-run
bun run ops:inspect-run <run-id>
bun run ops:inspect-run <run-id> --full
```

The inspection command reads the database in `DATABASE_URL`. With a run ID it prints JSON with task outcomes, provider timing and errors, and the reasons that search branches were admitted, skipped, or delayed. Decision records are available for rounds run after the diagnostics migration. The full form includes report text, source captures, and stored provider answers. It is intended for local operator use and may contain private research content.

The member `summary` comes first in the JSON. It has the totals of the run, so that you do not sum the calls and the tasks:

- `summary.cost` has the calls of the run and their charge, as a whole and in `byOperation` for each operation. `knownUsd` is the sum of the charges that the providers stated and of the charges that an adapter estimated. `uncertainUsd` is the sum of the reservations of the calls that reached a provider and stated no charge, for example a call that timed out. The API states the same charge in `usage` of the run.
- `summary.evidence` has the passages and the claims of the branch tasks. `passages` is the sum of three counts. A model can read no passage of `unreadable`, because the ledger or the store refuses the capture of its source. No model read a passage of `aboveLimit`, because it was above the limit of passages of one extraction (`RESEARCH_<MODE>_EXTRACTION_PASSAGES`). The extractions read `read`. `stated` is the count of the claims that the extractions stated. `kept` is the count of the claims that quote a passage that the model read. `candidates` is the count of the claims that the ledger accepted. Each sum counts a value once for each task.

The result of each branch task in `tasks` states the same counts of the evidence in `reading`.

Two commands delete a run:

- The owner of the run sends `DELETE /v1/research-runs/{id}` with its key. The API answers `204`. A request without the key receives `401`. The API answers `404` for a run of another owner, and it deletes nothing.
- An operator runs `bun run ops:delete-run <run id>`. The command needs `DATABASE_URL`, and it deletes the run of each owner. It prints the identifier, the owner and the status of the run, and it exits with the status `0`. When the run does not exist, it prints `The operator command did not run. Run "<run id>" does not exist. The command deleted nothing.` and it exits with the status `1`.

The retention policy of a deployment has two optional variables. Each is a number of days, and an integer above 0:

- `RESEARCH_RUN_RETENTION_DAYS` is the longest age of a run that ended. A run ended when its status is `completed`, `partial`, `failed` or `cancelled`. The age of a run counts from its last change.
- `RESEARCH_SOURCE_RETENTION_DAYS` is the longest age of a captured content of a source. Only the content goes. The source stays as a record with its address, its title and the hash of its content, and the run stays with its events, its evidence and its report.

`bun run ops:retention` applies the policy one time. It reads `DATABASE_URL` and the two variables from the environment of the process. `bun run` also reads the `.env` file of the root directory, and a variable of the shell has priority.

```bash
# Apply the retention policy of the deployment: runs that ended 30 days ago, captures that are 7 days old
RESEARCH_RUN_RETENTION_DAYS=30 RESEARCH_SOURCE_RETENTION_DAYS=7 bun run ops:retention
```

- The command prints the number of the runs and of the captured contents that it deleted, and it exits with the status `0`.
- A run that is still active stays in each case.
- When the deployment states no duration, the command changes nothing. It prints `The operator command did not run. The deployment states no retention duration. Set RESEARCH_RUN_RETENTION_DAYS, RESEARCH_SOURCE_RETENTION_DAYS, or both.` and it exits with the status `1`.
- When a duration is not valid, the command changes nothing. The message names the variable, and the exit status is `1`.
- When the database lacks a migration, the command changes nothing. The message asks for `bun run db:migrate`.

The API and the worker do not delete on a schedule. Only the operator command applies the policy. Thus a deployment selects when its data goes: run `bun run ops:retention` from a scheduler, for example a job of cron or a timer of systemd. Without the two variables, a deployment keeps each run and each captured content.

### Limit variables of a run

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

### Tuning variables of a mode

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

### The frontier writer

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

### Local inference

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

### Start the API, the worker and the web client

Start the API and the worker as in the section above. Then start the web client in a third terminal:

```bash
# Terminal 3: the web client
DEEP_SPRINTER_API_URL=http://127.0.0.1:3001 DEEP_SPRINTER_API_KEY=<key> bun run --cwd web dev
```

Open `http://127.0.0.1:3000` in a browser. The web client sends the requests of its pages to the API through its route `/api/v1`. `DEEP_SPRINTER_API_URL` is the address of the API, and `http://127.0.0.1:3001` is the default. When the API has a key, set the same key in `DEEP_SPRINTER_API_KEY`: the web client sends the key to the API. The browser needs no key. Set the two variables in the command of the web client. The web client reads no variable from the `.env` file of the root directory.

### Start the three processes with one command

`bun run dev` starts the API, a worker in the fixture mode and the web client in one terminal. The API needs `DATABASE_URL` and the migrations of step 5 of the quickstart. The worker uses the stored fixtures, thus the command needs no key of a provider.

```bash
bun run dev
```

The command selects a free port of the loopback interface for the API and a second free port for the web client, then prints the two addresses. The web client sends its requests to `http://127.0.0.1:<port of the API>`. When you set `HOST` to another address, set `DEEP_SPRINTER_API_URL` to the address where the web client reaches the API. The command reads the key of the API as the API reads it: the environment first, then the `.env` file of the root directory. It gives the same key to the web client.

Press Ctrl+C to stop the three processes. When one process ends, the command stops the other two and ends with the status 1. To stop one process alone, for example the API, start the three processes in three terminals as the two sections above describe.

Set `PORT` to select the port of the API. An empty value or `0` selects a free port. Set `WEB_PORT` to select the port of the web client.

`bun run dev:api-worker` starts only the API and a worker in the fixture mode. It starts no web client:

```bash
bun run dev:api-worker
```

### The database of the tests

`bun run test` also runs tests that need PostgreSQL, for example `tests/persistence.test.ts`, `tests/worker.test.ts` and `tests/security.test.ts`. It runs the tests of `spikes/absurd-coordinator` and the integration tests of `tests/integration` too. These tests create and drop their own databases on a PostgreSQL server of this machine. Bun reads `TEST_DATABASE_URL` from the `.env` file of step 1.

- With `TEST_DATABASE_URL`, the tests use that server. The database of step 2 serves, and your machine needs no PostgreSQL installation. The tests refuse a server on another host.
- To use the server binaries of your machine, remove the line for `TEST_DATABASE_URL` from `.env`, or set an empty value. Without `TEST_DATABASE_URL`, the tests start a throwaway PostgreSQL cluster from these binaries, for example `/usr/lib/postgresql/16/bin`. A machine without Docker with Compose needs them. On Ubuntu, install them with `sudo apt-get install -y postgresql`. The package also starts a system cluster on port 5432. The tests do not use that cluster. Set `SPIKE_PG_BIN` when the binaries are in a different directory.

When the tests cannot reach the server of `TEST_DATABASE_URL`, step 2 did not start the database, or the port of `TEST_DATABASE_URL` is not the port of the database. Run `docker compose up -d`. Then `docker compose port postgres 5432` prints the port of the database. `POSTGRES_PORT`, `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` must have that port ([Local database](#local-database)). The message `TEST_DATABASE_URL is not a connection URL` means that the value of that variable in `.env` is not a connection URL. Copy the line of the variable from `.env.example`. [Spike README](spikes/absurd-coordinator/README.md)

### Integration tests of the API and the worker

`bun run test:integration` is the integration command. It runs the files of `tests/integration`. The web client is off, and the providers are the stored fixtures. The tests start the documented entries, `bun run dev:api` and `bun run dev:worker`, as processes with `PROVIDER_MODE=fixture`. The API listens on a free port. Each file makes its own private database on the server of the tests, so you need no manual database setup.

The integration tests prove these points:

- A client with the key discovers the capabilities, creates a run with an idempotency key, pages the events with `after`, and follows the stream. The client goes away and connects again with `Last-Event-ID`, and then with `?after=`. Each event comes one time, and no event is missing. The client reads the persisted report with its verification status.
- A request to finalize on one run stops its research, and the run writes its report. A request to cancel on another run ends that run.
- Each response and each event agrees with the OpenAPI document that the API publishes on `/v1/openapi.json`.
- The stream stays open when a run has no event: the client receives one heartbeat in each interval of 5 seconds.
- The worker starts in the live mode only with its three keys, and it starts in the fixture mode without a key.
- A deployment that copies `.env.example` as `.env` offers no writer mode `sota`.
- An install of the packages of production alone runs the migration, the worker and the API (`scripts/production-install.sh`).

`bun run test` runs these files too. CI runs the integration command as its own step, with a PostgreSQL service.

### Verify command

`bun run verify` runs the checks of steps 1 to 4 and the checks of the evaluation on one tree. The script `scripts/verify.sh` changes no file of the tree where it starts. Use the command to check a change, or as the check of a plan. The checks of the evaluation need Python. [eval/README.md](eval/README.md) asks for Python 3.12 or later. With a warm package cache, the command takes about six minutes on a machine with no other load, and the step of the tests takes about four of them.

The script does these steps:

1. It copies the tree to a new directory under `${TMPDIR:-/tmp}`. The copy has no `.git`, `.env`, `node_modules`, `to-do.json` or `to-do.schema.json`.
2. It starts one private PostgreSQL server for the copy. With Docker and Compose, the server is the Compose project `${LOOPER_RESOURCE_PREFIX:-ds_verify}_db`. Without Docker, the server is a private cluster from `/usr/lib/postgresql/*/bin`. The script reads the port from the server.
3. It makes the `.env` file of the copy from `.env.example`. It sets `DATABASE_URL` and `TEST_DATABASE_URL` in that file to the private server.
4. It runs `bun install --frozen-lockfile`, `bun install --frozen-lockfile --cwd web`, `bun run typecheck` and `bun run test` in the copy, in this order.
5. It runs the two checks of the evaluation in the copy: `python3 -B -m unittest discover -s eval/tests`, then `bun run modegolden`. Each check gets the address of the private server in `TEST_DATABASE_URL`, and it removes the databases that it makes.
6. It removes its server, its databases and its copy. It also does this after a signal.

- The exit status is 0 only when each step ends with status 0 and the summary lines of `bun run test` show no failed test. The time limits are 600 seconds for each install, 900 seconds for the type check, 2400 seconds for the tests and 900 seconds for each check of the evaluation. A step that reaches its time limit ends the command with an exit status other than 0.
- When a step fails and the server is Compose, the script keeps the log of the PostgreSQL container before it removes the container. When the script keeps the log, the last line of its output names the file `postgres.log`. A run of Looper keeps that file in the directory of the artifacts of the operation (`LOOPER_ARTIFACT_DIR`). Without that directory, the file is in `ds-verify-postgres-log.<pid>` under `${TMPDIR:-/tmp}`, and the block in the cleanup file of Looper removes that directory after the operation.
- The command stops at once when `bun.lock` or `web/bun.lock` is missing. Bun 1.4.4 installs without a lockfile, so the script makes that case an error.
- The steps do not get the API keys, the base URLs and the database variables of your shell. The `.env` file of the copy sets the database of the tests.
- `TEST_DATABASE_URL` can name the server of the tests. When the variable is in the environment of the script and names a server on the local host, the script uses that server and starts none. The script does not remove that server. A server on another host stops the script with an error.
- The `.env` file of the tree has no effect on this choice. Only Bun reads that file. The script is a Bash script, so it sees `TEST_DATABASE_URL` only when the variable is in the environment of the shell that starts the command.
- Do not start two commands with the default project name at the same time on one Docker host. Set `LOOPER_RESOURCE_PREFIX` to a different value for each command.
- With `LOOPER_RESOURCE_CLEANUP_FILE`, the script adds the commands for the removal of its resources to that file before it creates a resource.

### Web client

`web` is a separate package with its own lockfile. You can install it and run its checks from the root directory.

```bash
bun install --frozen-lockfile --cwd web
bun run --cwd web typecheck
bun run --cwd web test
```

The root commands `bun run typecheck` and `bun run test` run the two web commands after the root checks. Use `bun run test`, because `bun test` starts the Bun test runner and does not run the `test` script of the root package. To run the web client with the API and a worker, see [Start the three processes with one command](#start-the-three-processes-with-one-command).

## Licensing & Attribution Notice

This project builds on architectural patterns and evaluation baselines from [`nibzard/durable-researcher`](https://github.com/nibzard/durable-researcher) (upstream fork `steel-experiments/durable-researcher`). Verifying upstream license and attribution obligations is tracked as a pre-Milestone-1 check before commercial redistribution or adding a `LICENSE` file.
