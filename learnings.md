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

### Upstream inventory

Checked on 2026-11-27 at revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`. The [upstream inventory](docs/upstream-inventory.md) records the pin and each `spec.md` §10.1 path with its tests and treatment. It also records the `/v1` behavior and the evaluation baseline. The check was static. No upstream file was copied.

- The source repository is `steel-experiments/durable-researcher`. `nibzard/durable-researcher` is its fork. `spec.md` §10.2 states the reverse. Both serve the same commit.
- All 16 paths of `spec.md` §10.1 exist at the pin. The treatment today is reference only, except for the datasets.
- The default harness through the upstream API is `campaign_pulses` for every depth. The deep case of the selector applies only to direct service calls.
- The upstream bearer key maps each caller to one owner, `default`. A foreign owner gets 404.

Differences between the upstream `/v1` behavior and the Deep Sprinter contract, for T009 acceptance 4. The full table is in inventory section 6.10.

- `depth`: upstream accepts `quick`, `standard` and `deep`. The contract uses `quick` and `deep`.
- `optimizeFor`: upstream accepts `quality`, `latency`, `cost` and `balanced`. The contract uses `latency`, `balanced` and `quality`.
- Omitted `harness`: upstream selects `campaign_pulses`. The contract behavior is open (T009).
- Run status: upstream uses `running` and has no `partial`. The contract uses `researching`, `synthesizing`, `verifying` and `partial`.
- Event cursor: upstream uses a global event identifier. The contract uses a per-run `seq`. The `after` semantics stay the same: an exclusive lower bound.
- Event types: upstream stores lifecycle events only.
- Unknown `/v1` route: upstream returns 400. The local stub returns a plain 404.
- Problem `type`: upstream uses `https://durable-researcher.local/problems/<code>`, and the type of `bad_request` for 405. The local stub returns `about:blank`.
- Unknown request fields: the upstream validator ignores them. The upstream OpenAPI schema forbids them.
- List runs: upstream has `limit` from 1 to 100 and no cursor.
- Upstream has pause and resume actions and three read endpoints (`pulses`, `tasks`, `artifacts`). The contract table does not list them.
- Upstream has no `DELETE`, `/v1/capabilities`, `/sources` or `/stream`.
- A replayed create request restarts an inactive upstream run.
- Upstream enforces the time and cost budgets for campaigns only.

Evaluation facts, for T030, T031, T032 and T043. The full data is in inventory section 7.

- The four `modegolden` tasks are placeholders. Upstream runs them with the real agent loop. No fixture path and no stored output exists.
- The benchmark runner sets a browse cache key that persists across runs. A timed-out child process is not stopped.
- The judge cache ignores the report content and the judge settings. A malformed judge response is stored as unmet.
- All 12 development tasks have a stored report. The per-task scores are in inventory section 7.5.
- Ten stored verdicts are parse failures that count as unmet. None of them is in the 12 development tasks.

### Upstream licensing and attribution

Checked on 2026-11-27. Commands, counts and open questions are in the [licensing research notes](/notes/deep-sprinter-licensing.md). Task T003 holds the operator decision.

- Upstream code has no license grant in writing. At revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840` the `README.md` ends with `## License` and the word `MIT` only. No `LICENSE`, `COPYING` or `NOTICE` file exists on any of the 21 branches. The `package.json` has no `license` field, and GitHub reports no license. [README](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/README.md#L350-L352) · [Package manifest](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/package.json) · [License endpoint](https://api.github.com/repos/nibzard/durable-researcher/license)
- No copyright holder is named. The source repository belongs to the `steel-experiments` organization ("Steel Labs"). GitHub user `nibzard` is the only contributor. `nibzard/durable-researcher` is a fork with an identical tree. [Source repository](https://github.com/steel-experiments/durable-researcher) · [Fork](https://github.com/nibzard/durable-researcher)
- The datasets are safe to use now. DRACO is under the MIT license with "Copyright 2026 Perplexity AI, Inc." [DRACO license](https://huggingface.co/datasets/perplexity-ai/draco/blob/ce076749809027649ebd331bcb70f42bf720d387/LICENSE). ResearchRubrics declares the MIT license on its Hugging Face card and in its GitHub `LICENSE` file. The copyright line in that file is a placeholder. [ResearchRubrics card](https://huggingface.co/datasets/ScaleAI/researchrubrics/blob/85de3115053d1453ed612caacf4a405edc1ad756/README.md) · [ResearchRubrics license](https://github.com/scaleapi/researchrubrics/blob/2dc80e2d4c38ddd80439517c259d93c6954b193f/LICENSE). Download both datasets from Hugging Face at the pinned revisions and keep the notices.
- The stored outputs wait for the operator: 208 verdict files, 211 reports, 5 usage sidecars and the four `modegolden` tasks. They are part of the upstream repository. [Verdicts](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/results) · [Reports](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/responses). Cite the published scores and read these files in place.
- Copying or adapting upstream code, prompts, tests or the evaluator also waits for the operator. A root `LICENSE` file waits too. Until then, read upstream as a reference and write independent code from the written behavior.
- Safe now without that decision: reading and citing upstream, and using the two datasets. Running the unmodified upstream checkout outside this repository for local benchmarking is also safe now. Commit no upstream file.
- Three drafts that are not published are in `docs/attribution/`. They are a license text, an attribution notice and an inquiry to the upstream maintainer. Task T003 uses the inquiry. Task T083 uses the license and notice drafts.
