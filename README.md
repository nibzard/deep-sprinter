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
web/               # Next.js + React + shadcn/ui + json-render client scaffold
eval/              # Evaluation suite & benchmark manifests (modegolden, DRACO, ResearchRubrics)
tests/             # Domain, API contract, architecture boundary & integration tests
scripts/           # Verify command of a tree (verify.sh), the check of the install of production (production-install.sh) and the command that starts the three processes (dev.sh)
```

## Quickstart

You need Git, Docker with the Compose plugin, and Bun. The `packageManager` member of `package.json` names the version of Bun, and CI installs that version. The root package holds the application programming interface (API) and the worker. The `web` package holds the web client.

```bash
# 1. Start the local PostgreSQL database
docker compose up -d

# 2. Configure environment variables
cp .env.example .env
docker compose port postgres 5432   # prints 127.0.0.1:<host-port>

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

In step 2, open `.env`. The file has one line for `DATABASE_URL` and one line for `TEST_DATABASE_URL`, and each line contains `<host-port>`. In each line, replace `<host-port>` with the port that `docker compose port postgres 5432` prints. `TEST_DATABASE_URL` then has the same value as `DATABASE_URL`. The tests of step 4 use `TEST_DATABASE_URL`, and your machine needs no PostgreSQL installation. The migrations of step 5 use `DATABASE_URL`. See [The database of the tests](#the-database-of-the-tests).

The API needs `DATABASE_URL` and the migrations of step 5. The file has a comment for the key of the API, `DEEP_SPRINTER_API_KEY`. Step 6 reads the mode of the worker, `PROVIDER_MODE`, from this file. See [Start the API and the worker without the web client](#start-the-api-and-the-worker-without-the-web-client).

The API listens on address `HOST` and port `PORT`. The defaults are `127.0.0.1` and `3001`, so only this machine can reach the API. The start-up log line names the address and the port. To let other machines reach the API, set `HOST` to an address of this machine, or to `0.0.0.0` to listen on each interface. Set `DEEP_SPRINTER_API_KEY` before you do this. Without a key, the API is open.

### Local database

`docker-compose.yml` starts one PostgreSQL database for each checkout.

- Compose names the project after the directory of the checkout. Each checkout gets its own container, network and data volume.
- The database listens on `127.0.0.1` only. If `POSTGRES_PORT` is empty, Docker selects a free host port. Thus the quickstart also works when another PostgreSQL server uses port 5432. The selected port can change when Docker recreates the container.
- To keep the port stable, set `POSTGRES_PORT` to a free port in `.env` and run `docker compose up -d` again. Compose recreates the container with that port and keeps the data. Then use this port in `DATABASE_URL` and in `TEST_DATABASE_URL`.
- Two checkouts with different directory names can run at the same time. If both directories have the same name, set `COMPOSE_PROJECT_NAME` to a different value in the `.env` file of one checkout.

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

`bun run dev:worker` reads `PROVIDER_MODE`:

- `PROVIDER_MODE=live` is the value in `.env.example`. In the live mode, the worker makes the Cerebras adapter, the Parallel adapter and the Jev decision adapter. The worker does not start without `CEREBRAS_API_KEY`, `PARALLEL_API_KEY` and `TYPESAFE_API_KEY`. Without the first key, it prints `The worker did not start. ProviderError: CEREBRAS_API_KEY is not set. The live mode of the worker needs the key of the cerebras provider.` and it ends with the status 1. With the three keys, the worker starts, and its start-up log line is `The worker started in the live mode. Search adapters: parallel.`
- `DECISION_PROVIDER` selects the adapter of the decisions. The worker and the API read it. `jev` is the hosted adapter, and this build makes no other adapter: a different value stops the worker and the API at their start, and the message names the value.
- `DECISION_MODEL` is optional. Without it, the adapter requests `jev-latest`. The API seals the model into the calibration of each new run, and the worker makes one Jev decision provider for each calibration of its runs. The placeholder `<deployment-selected-model-id>` and an empty value select no model.
- When Jev does not answer, or when a judgment is not certain, the worker can ask the research model of the run. Each call of that fallback needs a reservation of the budget. In this build, the worker makes no reservation, so the fallback uses its rules only. T049 (round m3) adds the reservations.
- `PROVIDER_MODE=fixture` starts the worker without a key. Use this mode for development and tests only. The worker refuses `fixture` when `NODE_ENV` is `production`. The start-up log line of the worker has this label: `FIXTURE MODE: stored test fixtures, not live providers`.
- The first start of a worker on a database makes the five queues of Absurd. `bun run db:migrate` must run before it.

For development with the stored fixtures, start the API in one terminal and a worker in a second terminal. A variable of the command line has priority over the `.env` file. To use a free port, set `PORT` to `0`. The start-up log line of the API then names the port.

```bash
# Terminal 1: the API with a key
DEEP_SPRINTER_API_KEY=<key> PORT=0 bun run dev:api

# Terminal 2: one worker with the stored fixtures
PROVIDER_MODE=fixture bun run dev:worker

# A client of the API: it sends the key in the header
curl -H "Authorization: Bearer <key>" http://127.0.0.1:<port>/v1/capabilities
```

`GET /v1/capabilities` names the writer modes of the deployment. The API offers the mode `sota` only when a worker of the deployment can write with it. Three conditions make `sota` available:

1. A worker of the build has the adapter of the frontier provider. The list `FRONTIER_WRITER_PROVIDERS` in `src/providers/writing/selection.ts` names each provider with an adapter. **The list is empty in this build.** No worker can write a report with `sota`, so the API offers `default` only. T061 in round m4 adds the adapter, adds its provider to the list, and makes the lines of the keys in `.env.example` active.
2. `FRONTIER_MODEL` names a model. An empty value and the placeholder `<deployment-selected-model-id>` name no model.
3. The key of the provider that `FRONTIER_PROVIDER` names has a value. The default provider is `anthropic`, and its key is `ANTHROPIC_API_KEY`. When conditions 1 and 2 are true and the key has no value, the API does not start. The message names the variable of the key.

In this build, condition 1 is false for each value of `FRONTIER_MODEL`. The response has `sotaAvailable false` and `writerModes ["default"]`, and a request with `reportWriterMode "sota"` gets `400 harness_unavailable` with the modes that are available. The web client shows no option **SOTA**. The API starts without an error, also when the key has no value. When `FRONTIER_MODEL` names a model, the log of the API gets one line of the level `warn`. The line names the model and the provider, and it names no key.

A run that a client creates starts at once: the API puts the first task of the run in the queue of the coordinator, and the worker starts the research in less than a second.

A proxy or a load balancer in front of the API must not buffer `text/event-stream`. `X-Accel-Buffering: no` is the switch of nginx, and the API sends this header with each stream. The proxy must also have a timeout of inactivity above 5 seconds, because the API sends a heartbeat after 5 seconds without an event.

### Limit variables of a run

The build of Milestone 1 enforces three limit variables for each mode, `fast` and `deep`. `<MODE>` is `FAST` or `DEEP` in the name of a variable:

- `RESEARCH_<MODE>_MAX_COST_USD` is the most that one run spends, in dollars.
- `RESEARCH_<MODE>_WALL_CLOCK_MS` is the time of one run, from its creation, in milliseconds.
- `RESEARCH_<MODE>_EVIDENCE_DEADLINE_MS` is the latest time at which the research of a run stops, in milliseconds from its creation.

The values in `.env.example` are the values of the presets. The six variables work in this way:

1. The API reads them at its start, from its environment. Set them in the environment of the API. The worker reads none of them, because each run has its limits in its configuration.
2. A cost is digits, with an optional decimal part. A duration is digits only. Each must be above 0. A different value stops the API at its start, and the message names the variable. An empty variable or a missing variable leaves the value of the preset.
3. `GET /v1/capabilities` publishes the limits in `limits.fast` and `limits.deep`.
4. The API seals the limits into each new run. A request can lower a limit with `harness.maxCostUsd`, `harness.maxWallClockMs` or `harness.researchDeadlineMs`. A request cannot raise a limit above the value of the deployment.
5. The worker enforces the limits of the run. The budget refuses a provider call that needs more spend than the run has left. The research stops at its deadline. A run with no final report at the end of its wall clock fails with the stop reason `deadline`.

The other limit variables of `.env.example` are comments in this build, because no code reads them: the five in-flight caps `RESEARCH_MAX_ACTIVE_RUNS`, `RESEARCH_MAX_RESEARCH_MODEL_INFLIGHT`, `RESEARCH_MAX_SEARCH_INFLIGHT`, `RESEARCH_MAX_DECISION_INFLIGHT` and `RESEARCH_MAX_SYNTHESIS_INFLIGHT`, and the limit of spend for a day, `RESEARCH_ACCOUNT_DAILY_MAX_COST_USD`. A comment on each line names the round and the task that add the code. The same rule holds for `INFERENCE_PROFILE`, `DECISION_BASE_URL`, `STEEL_API_KEY` and `ANTHROPIC_API_KEY`: each line becomes active when its task adds the code that reads it. The worker and the API read `DECISION_PROVIDER`, `DECISION_MODEL` and `TYPESAFE_API_KEY` in this build. `DECISION_PROVIDER` and `TYPESAFE_API_KEY` are active lines. `DECISION_MODEL` is optional, so its line is a comment. The API reads `FRONTIER_PROVIDER` and `FRONTIER_MODEL`, so their lines are active.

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

`bun run test` also runs `tests/persistence.test.ts`, the tests of `spikes/absurd-coordinator` and the integration tests of `tests/integration`. These tests create and drop their own databases on a PostgreSQL server of this machine. Bun reads `TEST_DATABASE_URL` from the `.env` file of step 2.

- With `TEST_DATABASE_URL`, the tests use that server. The database of step 1 serves, and your machine needs no PostgreSQL installation. The tests refuse a server on another host.
- To use the server binaries of your machine, remove the line for `TEST_DATABASE_URL` from `.env`, or set an empty value. Without `TEST_DATABASE_URL`, the tests start a throwaway PostgreSQL cluster from these binaries, for example `/usr/lib/postgresql/16/bin`. A machine without Docker with Compose needs them. On Ubuntu, install them with `sudo apt-get install -y postgresql`. The package also starts a system cluster on port 5432. The tests do not use that cluster. Set `SPIKE_PG_BIN` when the binaries are in a different directory.

When the tests cannot reach the server of `TEST_DATABASE_URL`, step 1 did not start it, or the port changed. Run `docker compose up -d` and `docker compose port postgres 5432`. Then correct the port in both variables. The message `TEST_DATABASE_URL is not a connection URL` means that the line of `TEST_DATABASE_URL` still has `<host-port>`. Replace it in both lines. [Spike README](spikes/absurd-coordinator/README.md)

### Integration tests of the API and the worker

`bun run test:integration` is the integration command. It runs the files of `tests/integration`. The web client is off, and the providers are the stored fixtures. The tests start the documented entries, `bun run dev:api` and `bun run dev:worker`, as processes with `PROVIDER_MODE=fixture`. The API listens on a free port. Each file makes its own private database on the server of the tests, so you need no manual database setup.

The integration tests prove these points:

- A client with the key discovers the capabilities, creates a run with an idempotency key, pages the events with `after`, and follows the stream. The client goes away and connects again with `Last-Event-ID`, and then with `?after=`. Each event comes one time, and no event is missing. The client reads the persisted report with its verification status.
- A request to finalize on one run stops its research, and the run writes its report. A request to cancel on another run ends that run.
- Each response and each event agrees with the OpenAPI document that the API publishes on `/v1/openapi.json`.
- The stream stays open when a run has no event: the client receives one heartbeat in each interval of 5 seconds.
- The worker starts in the live mode only with its three keys, and it starts in the fixture mode without a key.
- No deployment of this build offers the writer mode `sota`. `GET /v1/capabilities` states `sotaAvailable false` and `writerModes ["default"]` when `.env` is a copy of `.env.example`, and also when `FRONTIER_MODEL` names a model, with the key of its provider or without it. A create request with `reportWriterMode "sota"` then gets `400 harness_unavailable`. The log of the start of the API names a frontier model that no worker can use.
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
