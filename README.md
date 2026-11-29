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
tests/             # Domain, API contract & architecture boundary tests
scripts/           # Verify command of a tree (verify.sh)
```

## Quickstart

You need Git, Docker with the Compose plugin, and Bun. The root package holds the application programming interface (API) and the worker. The `web` package holds the web client.

```bash
# 1. Start the local PostgreSQL database
docker compose up -d

# 2. Configure environment variables
cp .env.example .env
docker compose port postgres 5432   # prints 127.0.0.1:<host-port>

# 3. Install the dependencies of the root package and the web client
bun install --frozen-lockfile
bun install --frozen-lockfile --cwd web

# Run all checks of steps 1 to 4 on a copy of the tree (optional). See "Verify command".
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

The API listens on address `HOST` and port `PORT`. The defaults are `127.0.0.1` and `3001`, so only this machine can reach the API. The start-up log line names the address and the port. To use a free port and check the API, run these commands:

```bash
PORT=3002 bun run dev:api
curl http://127.0.0.1:3002/healthz
```

To let other machines reach the API, set `HOST` to an address of this machine, or to `0.0.0.0` to listen on each interface. Set `DEEP_SPRINTER_API_KEY` before you do this. Without a key, the API is open.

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

### The database of the tests

`bun run test` also runs `tests/persistence.test.ts` and the tests of `spikes/absurd-coordinator`. These tests create and drop their own databases on a PostgreSQL server of this machine. Bun reads `TEST_DATABASE_URL` from the `.env` file of step 2.

- With `TEST_DATABASE_URL`, the tests use that server. The database of step 1 serves, and your machine needs no PostgreSQL installation. The tests refuse a server on another host.
- To use the server binaries of your machine, remove the line for `TEST_DATABASE_URL` from `.env`, or set an empty value. Without `TEST_DATABASE_URL`, the tests start a throwaway PostgreSQL cluster from these binaries, for example `/usr/lib/postgresql/16/bin`. A machine without Docker with Compose needs them. On Ubuntu, install them with `sudo apt-get install -y postgresql`. The package also starts a system cluster on port 5432. The tests do not use that cluster. Set `SPIKE_PG_BIN` when the binaries are in a different directory.

When the tests cannot reach the server of `TEST_DATABASE_URL`, step 1 did not start it, or the port changed. Run `docker compose up -d` and `docker compose port postgres 5432`. Then correct the port in both variables. The message `TEST_DATABASE_URL is not a connection URL` means that the line of `TEST_DATABASE_URL` still has `<host-port>`. Replace it in both lines. [Spike README](spikes/absurd-coordinator/README.md)

### Verify command

`bun run verify` runs the checks of steps 1 to 4 on one tree. The script `scripts/verify.sh` changes no file of the tree where it starts. Use the command to check a change, or as the check of a plan. With a warm package cache, the command takes about one minute.

The script does these steps:

1. It copies the tree to a new directory under `${TMPDIR:-/tmp}`. The copy has no `.git`, `.env`, `node_modules`, `to-do.json` or `to-do.schema.json`.
2. It starts one private PostgreSQL server for the copy. With Docker and Compose, the server is the Compose project `${LOOPER_RESOURCE_PREFIX:-ds_verify}_db`. Without Docker, the server is a private cluster from `/usr/lib/postgresql/*/bin`. The script reads the port from the server.
3. It makes the `.env` file of the copy from `.env.example`. It sets `DATABASE_URL` and `TEST_DATABASE_URL` in that file to the private server.
4. It runs `bun install --frozen-lockfile`, `bun install --frozen-lockfile --cwd web`, `bun run typecheck` and `bun run test` in the copy, in this order.
5. It removes its server, its databases and its copy. It also does this after a signal.

- The exit status is 0 only when each step ends with status 0 and the summary lines of `bun run test` show no failed test. The time limits are 600 seconds for each install, 900 seconds for the type check and 2400 seconds for the tests. A step that reaches its time limit ends the command with an exit status other than 0.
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

The root commands `bun run typecheck` and `bun run test` run the two web commands after the root checks. Use `bun run test`, because `bun test` starts the Bun test runner and does not run the `test` script of the root package. The web client has no pages yet.

## Licensing & Attribution Notice

This project builds on architectural patterns and evaluation baselines from [`nibzard/durable-researcher`](https://github.com/nibzard/durable-researcher) (upstream fork `steel-experiments/durable-researcher`). Verifying upstream license and attribution obligations is tracked as a pre-Milestone-1 check before commercial redistribution or adding a `LICENSE` file.
