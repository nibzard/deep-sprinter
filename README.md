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

# 4. Check the types and run the unit tests of the root package and the web client
bun run typecheck
bun run test

# 5. Run the API or worker entry points
bun run dev:api
bun run dev:worker
```

In step 2, open `.env`. Set `DATABASE_URL` to `postgresql://postgres:postgres@127.0.0.1:<host-port>/deep_sprinter`. Use the port that `docker compose port postgres 5432` prints.

The API listens on port `PORT`. The default is `3001`. To use a free port and check the API, run these commands:

```bash
PORT=3002 bun run dev:api
curl http://127.0.0.1:3002/healthz
```

### Local database

`docker-compose.yml` starts one PostgreSQL database for each checkout.

- Compose names the project after the directory of the checkout. Each checkout gets its own container, network and data volume.
- The database listens on `127.0.0.1` only. If `POSTGRES_PORT` is empty, Docker selects a free host port. Thus the quickstart also works when another PostgreSQL server uses port 5432. The selected port can change when Docker recreates the container.
- To keep the port stable, set `POSTGRES_PORT` to a free port in `.env` and run `docker compose up -d` again. Compose recreates the container with that port and keeps the data. Then use this port in `DATABASE_URL`.
- Two checkouts with different directory names can run at the same time. If both directories have the same name, set `COMPOSE_PROJECT_NAME` to a different value in the `.env` file of one checkout.

Stop only the database of your checkout. Run these commands from the directory of that checkout.

```bash
docker compose down             # stops the container and keeps the data volume
docker compose down --volumes   # also deletes the data volume
```

Do not stop a PostgreSQL service or a container that you did not start from this file.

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
