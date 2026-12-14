# Testing

This page tells how to run the tests, the integration tests and the full verification of a tree.

## Contents

- [The database of the tests](#the-database-of-the-tests)
- [Integration tests of the API and the worker](#integration-tests-of-the-api-and-the-worker)
- [Verify command](#verify-command)
- [Web client](#web-client)

## The database of the tests

`bun run test` also runs tests that need PostgreSQL, for example `tests/persistence.test.ts`, `tests/worker.test.ts` and `tests/security.test.ts`. It runs the tests of `spikes/absurd-coordinator` and the integration tests of `tests/integration` too. These tests create and drop their own databases on a PostgreSQL server of this machine. Bun reads `TEST_DATABASE_URL` from the `.env` file of step 1.

- With `TEST_DATABASE_URL`, the tests use that server. The database of step 2 serves, and your machine needs no PostgreSQL installation. The tests refuse a server on another host.
- To use the server binaries of your machine, remove the line for `TEST_DATABASE_URL` from `.env`, or set an empty value. Without `TEST_DATABASE_URL`, the tests start a throwaway PostgreSQL cluster from these binaries, for example `/usr/lib/postgresql/16/bin`. A machine without Docker with Compose needs them. On Ubuntu, install them with `sudo apt-get install -y postgresql`. The package also starts a system cluster on port 5432. The tests do not use that cluster. Set `SPIKE_PG_BIN` when the binaries are in a different directory.

When the tests cannot reach the server of `TEST_DATABASE_URL`, step 2 did not start the database, or the port of `TEST_DATABASE_URL` is not the port of the database. Run `docker compose up -d`. Then `docker compose port postgres 5432` prints the port of the database. `POSTGRES_PORT`, `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` must have that port ([Local database](setup.md#local-database)). The message `TEST_DATABASE_URL is not a connection URL` means that the value of that variable in `.env` is not a connection URL. Copy the line of the variable from `.env.example`. [Spike README](../spikes/absurd-coordinator/README.md)

## Integration tests of the API and the worker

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

## Verify command

`bun run verify` runs the checks of steps 1 to 4 of the [quickstart](../README.md#quickstart) and the checks of the evaluation on one tree. The script `scripts/verify.sh` changes no file of the tree where it starts. Use the command to check a change, or as the check of a plan. The checks of the evaluation need Python. [eval/README.md](../eval/README.md) asks for Python 3.12 or later. With a warm package cache, the command takes about six minutes on a machine with no other load, and the step of the tests takes about four of them.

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

## Web client

`web` is a separate package with its own lockfile. You can install it and run its checks from the root directory.

```bash
bun install --frozen-lockfile --cwd web
bun run --cwd web typecheck
bun run --cwd web test
```

The root commands `bun run typecheck` and `bun run test` run the two web commands after the root checks. Use `bun run test`, because `bun test` starts the Bun test runner and does not run the `test` script of the root package. To run the web client with the API and a worker, see [Start the three processes with one command](setup.md#start-the-three-processes-with-one-command).
