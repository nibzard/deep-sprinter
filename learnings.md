# Learnings

## 2026-11-27

- The baseline already has a TypeScript service interface, a Bun HTTP adapter and a versioned OpenAPI document. Reuse that boundary for the API-first design. [Server entry point](https://github.com/nibzard/durable-researcher/blob/master/src/api/server.ts) · [API routes](https://github.com/nibzard/durable-researcher/blob/master/src/api/routes.ts)
- Keep finding data in the public contract and json-render mapping in the web client. The API and worker can run without the web client.
- Open questions for implementation include stream behavior through the deployment proxy and schema parity between the client and API. See the [research notes](/notes/deep-sprinter-api-architecture.md).

### Benchmark design

- Reuse Durable Researcher's evaluator and add an HTTP runner for Deep Sprinter. Keep report generation and grading as separate stages. The upstream revision passed 125 offline tests. [Evaluation harness](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval)
- Use DRACO and ResearchRubrics for development. Start with four local fixture cases, 12 fixed live tasks and 20 held-out release tasks. Pin the task IDs and judge. Choose the judge and release budget during the pilot. See the [benchmark research notes](/notes/deep-sprinter-benchmarks.md) for checked results and proposed task IDs.

### Speed and spend

- Use adaptive concurrency, evidence-based stopping and atomic budget reservations in the scheduler. Reuse the provider-attempt ledger for the API usage summary and benchmark export.
- Grok web search is an external comparison for web research. Compare X Search separately. The provider reports per-request cost for tokens and tool use. See the [run controls research notes](/notes/deep-sprinter-run-controls.md).

### Document extraction and computation

- Durable Researcher has PDF and Monty adapters. Deep Sprinter can use a page-aware document adapter and one data-only execution tool.
- A local Bun 1.4.4 probe with Monty 1.7.0 confirmed structured inputs and exact decimal output. See the [Monty research notes](/notes/deep-sprinter-monty.md).

### Local inference

- Keep generation and decisions independently configurable. A local inference profile keeps decisions, generation, verification and fallback on local endpoints. Retrieval uses its own adapter. [Local inference research](/notes/deep-sprinter-local-inference.md)

### Contract validation

- Validate public contract data with the Zod schemas in `src/service/validation`. Call `parseContract`. It throws a `ContractValidationError` with `{ path, reason, message }` issues. [Schemas](src/service/validation/schemas.ts) · [Typed errors](src/service/validation/errors.ts)
- Keep public contract objects strict. The schema rejects each key that the contract does not define. Thus a misspelled limit such as `maxCostUSD` cannot leave a run on the server preset. This also applies the rule in spec.md §6.1 to reject unknown components, actions and HTML.
- Keep all text and count limits in `CONTRACT_LIMITS`. Most limits are engineering choices. Two limits have an external source. A comparison has two to five entries (spec.md §2.2). An idempotency key has at least 8 characters (the existing `/v1` route). [Limits](src/service/validation/primitives.ts)
- Required text must have a visible character. Whitespace, control and format characters do not count. Thus a title of zero-width spaces is rejected with reason `blank_text`.
- Do not use `z.url()` for source links. It changes its output: it trims the value and removes tab and newline characters. Then a stored link can differ from the submitted link. `SourceUrlSchema` accepts only an absolute http or https link without credentials, whitespace, control or invisible characters. [Zod string functions](https://zod.dev/api?id=strings)
- A source from a fixture or the local corpus needs an `https://` identifier. `SourceUrlSchema` rejects each other scheme.
- Write a date-time as an ISO 8601 string with `Z` or a `±HH:MM` offset. The default `z.iso.datetime()` accepts only `Z`. `ISODateTimeSchema` also accepts offsets. [Zod date-time functions](https://zod.dev/api?id=iso-datetimes)
- The upstream `/v1` request has more fields than the create payload in spec.md §8.3. `depth` is optional and also permits `standard`. `harness` is optional and has seven types. `optimizeFor` also permits `cost`. The upstream validator ignores unknown fields. `CreateRunPayloadSchema` is strict and accepts only the `massively_parallel` harness. Thus the HTTP layer must keep the existing request behavior for existing clients. [Upstream request validator](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/schemas.ts) · See the [research notes](/notes/deep-sprinter-api-architecture.md)
- `tests/contracts.validation.test.ts` makes `bun run typecheck` fail when a schema and its TypeScript type describe different fields. The check puts a marker on each optional field, because mutual assignability alone accepts a dropped optional field. Mutation runs on 2026-11-27 showed that the tests catch each removed rule and each dropped field.
