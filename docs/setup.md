# Setup and local development

This page has the full setup of the database, the API, the worker and the web client. The [README](../README.md) has the short path.

## Contents

- [Notes on the quickstart](#notes-on-the-quickstart)
- [Local database](#local-database)
- [Database migrations](#database-migrations)
- [Start the API and the worker without the web client](#start-the-api-and-the-worker-without-the-web-client)
- [The keys of the providers in a password store](#the-keys-of-the-providers-in-a-password-store)
- [Start the API, the worker and the web client](#start-the-api-the-worker-and-the-web-client)
- [Start the three processes with one command](#start-the-three-processes-with-one-command)

## Notes on the quickstart

The steps are the steps of the [quickstart](../README.md#quickstart).

You need Git, Docker with the Compose plugin, and Bun. The `packageManager` member of `package.json` names the version of Bun, and CI installs that version. The root package holds the application programming interface (API) and the worker. The `web` package holds the web client.

Step 1 makes `.env` from `.env.example`, and step 2 must come after it. Compose reads `POSTGRES_PORT` from `.env` when it makes the container. The example selects port `5433`. `DATABASE_URL` and `TEST_DATABASE_URL` have that port and the same value, so `.env` needs no change. When another server on your machine uses port `5433`, set a free port in the three variables before step 2. See [Local database](#local-database). The tests of step 4 use `TEST_DATABASE_URL`, and your machine needs no PostgreSQL installation. The migrations of step 5 use `DATABASE_URL`. See [The database of the tests](testing.md#the-database-of-the-tests).

The API needs `DATABASE_URL` and the migrations of step 5. The file has a comment for the key of the API, `DEEP_SPRINTER_API_KEY`. Step 6 starts the worker in the fixture mode. `bun run dev:worker` reads the mode of the worker, `PROVIDER_MODE`, from this file. See [Start the API and the worker without the web client](#start-the-api-and-the-worker-without-the-web-client).

The API listens on address `HOST` and port `PORT`. The defaults are `127.0.0.1` and `3001`, so only this machine can reach the API. The start-up log line names the address and the port. To let other machines reach the API, set `HOST` to an address of this machine, or to `0.0.0.0` to listen on each interface. Set `DEEP_SPRINTER_API_KEY` before you do this. Without a key, the API is open.

## Local database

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

## Database migrations

`bun run db:migrate` applies the migrations of `src/persistence/migrations` to the database of `DATABASE_URL`. Run it before you start the API and before each worker starts. Run it again after you get a change that adds a migration.

The command is safe to repeat, and it starts from an empty database:

- Each migration is one SQL file. `0001_initial_schema.sql` makes the tables of the application. `0002_absurd_0.5.1.sql` makes the schema of Absurd 0.5.1. It is a byte-for-byte copy of `spikes/absurd-coordinator/schema/absurd-0.5.1.sql`.
- The table `schema_migrations` keeps the identifier and the checksum of each migration that the database applied. The command applies a migration once. This is necessary for the schema of Absurd: it fails when it runs a second time.
- One run is one transaction. The database has each migration of the run or none of them. Two commands that start at the same time apply each migration once.
- The command stops with an error when a migration that the database applied has another checksum, or when the database has a migration that this checkout does not have.
- After the migrations, `select absurd.get_schema_version()` returns `0.5.1`.
- The first start of a worker on a database makes the five queues of Absurd in that database. Thus `bun run db:migrate` runs before the first worker: the queues need the schema of `0002_absurd_0.5.1.sql`.

## Start the API and the worker without the web client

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

Each caller that sends the key is the same owner. See [Retention and deletion](operations.md#retention-and-deletion) for the variables that state how long a run and a captured content stay.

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

## The keys of the providers in a password store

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

## Start the API, the worker and the web client

Start the API and the worker as in the section above. Then start the web client in a third terminal:

```bash
# Terminal 3: the web client
DEEP_SPRINTER_API_URL=http://127.0.0.1:3001 DEEP_SPRINTER_API_KEY=<key> bun run --cwd web dev
```

Open `http://127.0.0.1:3000` in a browser. The web client sends the requests of its pages to the API through its route `/api/v1`. `DEEP_SPRINTER_API_URL` is the address of the API, and `http://127.0.0.1:3001` is the default. When the API has a key, set the same key in `DEEP_SPRINTER_API_KEY`: the web client sends the key to the API. The browser needs no key. Set the two variables in the command of the web client. The web client reads no variable from the `.env` file of the root directory.

## Start the three processes with one command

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
