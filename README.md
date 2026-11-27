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

```bash
# 1. Start local PostgreSQL
docker compose up -d

# 2. Configure environment variables
cp .env.example .env

# 3. Install dev dependencies & verify contracts
bun install
bun run typecheck
bun test

# 4. Run the API or worker entry points
bun run dev:api
bun run dev:worker
```

## Licensing & Attribution Notice

This project builds on architectural patterns and evaluation baselines from [`nibzard/durable-researcher`](https://github.com/nibzard/durable-researcher) (upstream fork `steel-experiments/durable-researcher`). Verifying upstream license and attribution obligations is tracked as a pre-Milestone-1 check before commercial redistribution or adding a `LICENSE` file.
