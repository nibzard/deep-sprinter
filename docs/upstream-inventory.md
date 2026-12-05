# Upstream inventory

Research date: 2026-11-27. Task: T006. Scope: `spec.md` §10.1, §10.2 and §13.2.

Deep Sprinter extends the upstream project `durable-researcher`. This document is the shared record of that baseline. It has these parts:

1. The pinned revision and its verification.
2. The content, tests and planned treatment of each path in `spec.md` §10.1 and §10.2.
3. The behavior of the upstream `/v1` application programming interface (API).
4. The behavior of the upstream evaluation tool. It includes the stored baseline for the 12 development tasks.

Method and limits:

- Static reading only. I did not install, build or run upstream code for this inventory.
- I copied no upstream file, prompt, test, task or stored output into this repository. Identifiers and error strings appear as short references.
- Test counts are static counts of test declarations. They are not test results.
- Each statement about behavior comes from reading the code. When an upstream test checks the behavior, the document names the test.
- Line numbers refer to the pinned revision. All upstream links use the commit. This includes the paths where `spec.md` §10.1 links to `master`.

Where to look:

| Task | Section |
|---|---|
| T009, T015 (`/v1` contract) | Section 6, in particular 6.2 and 6.10 |
| T011 (evidence domain) | Section 4, rows 1 and 2 |
| T005 (durable coordinator) | Section 6.8 |
| T030, T031, T032, T043 (evaluation) | Section 7 |
| T003 (license decision) | Sections 1, 2 and 7.2 |

## 1. Pinned revision

| Item | Value |
|---|---|
| Repository | Source: `steel-experiments/durable-researcher`. Fork: [`nibzard/durable-researcher`][u-tree]. The GitHub API reports `nibzard` as a fork and names `steel-experiments` as its parent. [Source][u-repo-source] · [Fork][u-repo-fork] `spec.md` §10.2 states the reverse. Both repositories have the same tree at this commit. |
| Commit | [`6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`][u-commit] |
| Tree | `7be65cd5b2d90b9828f20c42e36958c89653aa19` |
| Parent commit | `82b934ff75bfe2aaa817fc7298b06602de953a9e` |
| Commit date | 2026-06-11T20:04:33Z |
| Check of `master` | 2026-11-27T12:01:15Z. Both repositories resolved `master` to this commit. |
| Check of the repository objects | 2026-11-27T12:50:31Z. GitHub reports no license for both repositories. |
| Archive | 4,422,479 bytes. Secure Hash Algorithm 256-bit (SHA-256) digest `7029cd124025440e780f136381066902b69553b51b02da9cbf721a84dfa3eab7`. Both repositories served the same bytes. |
| Tree size | 704 entries: 658 files and 46 directories |
| License state | No license grant in writing. Task T003 holds the operator decision. See `learnings.md`. |

Verification steps:

1. Read `refs/heads/master` of both repositories with anonymous GitHub API calls.
2. Read both commit objects. They point to the same tree.
3. Read both repository objects. GitHub reports the fork relation in one direction only. `nibzard/durable-researcher` is the fork.
4. Downloaded the commit archive from both repositories. The two archives are byte-identical.
5. Listed the full tree through the GitHub API. [Tree listing][u-tree-api]. The listing has 704 entries and is not truncated.
6. Computed the Git blob hash of each of the 658 extracted files. All 658 match the tree listing.

Rules for later tasks:

- Cite upstream with the commit. Do not cite `master`.
- The links in this document use the fork, as `learnings.md` does. Each link also works with the source repository, because both serve this commit.
- When `master` moves, diff the new tree against this pin. Record the difference in this document. Do not move the pin without a review.

## 2. Reuse waits for the license decision

**Note of 2026-11-30 (T089).** The decision of T003 is in force since 2026-11-27: Deep Sprinter relies on the declaration in the upstream `README.md` as the license grant, so the upstream material is under the MIT license, and a copy or an adaptation of code, prompts, tests and the evaluator is permitted with the attribution that the decision names. The label `reference only` and the rules for "now" below describe the state before that decision. The record is the part "Decision of 2026-11-27" of the section [Upstream licensing and attribution](../learnings.md#decision-of-2026-11-27) in `learnings.md`.

The treatments in section 4 assume that task T003 permits reuse. Without that decision, the rules in `learnings.md` apply:

- Permitted now: read and cite upstream. You can also write independent code from the written behavior. You can also use the two datasets from their publishers.
- Not permitted now: a copy or an adaptation of upstream material. This covers code, prompts, tests, the evaluator and the `modegolden` tasks. It also covers the stored reports, the verdicts and the documents.

So the treatment in effect today is **reference only** for every row of the table, except the datasets.

Treatment labels:

- **Keep**: use the upstream behavior and contract unchanged. After T003, the code can also be used.
- **Adapt**: keep the upstream concept or contract. Change the listed parts.
- **Reference only**: read for design input. Build a different implementation.

## 3. Layout at the pin

| Area | Size | Content |
|---|---|---|
| `src/` | 86 files, 17,072 lines | TypeScript on Bun, plus two Python adapters. Folders `api/`, `service/`, `tools/`, `tui/`, `adapters/`. [Source][u-src] |
| `tests/` | 59 files, 9,481 lines, 566 test declarations | `vitest` tests. [Tests][u-tests] |
| `eval/` | 461 files | Python evaluator, datasets, stored reports and verdicts. [Evaluation][u-eval] |
| `prompts/` | 4 Handlebars templates | System, plan, summarize and clarify prompts |
| `scripts/` | 10 files | Database setup, probes and smoke tests |
| `docs/` | 25 files | Architecture note, proposals, history. [Documents][u-docs] |
| `research/` | 1 file | LaTeX source of the DRACO paper. Reference only. [File][u-research-paper] |
| Root | 12 files | `README.md`, two redesign specifications, `package.json`, `bun.lock`, `docker-compose.yml` |

- HTTP adapter: `Bun.serve` and a handler from the standard `Request` to `Response`. HTTP is the Hypertext Transfer Protocol. [src/api/server.ts][u-server]
- Durable execution: `absurd-sdk` 0.3.0 and the `absurdctl` 0.3.0 tool.
- Agent loop: the Pi Agent software development kit (SDK). The default model is `zai:glm-5.1`. [src/config.ts L27-L58][u-config-model]
- Storage: PostgreSQL through `pg`. The project does not declare `pg`. It arrives as a peer dependency of `absurd-sdk`. [package.json][u-package]
- Browser and search: the Steel SDK.
- The tree has no continuous integration configuration.

Three upstream documents are proposals without an implementation: [evidence bundles][u-evidence-bundles], [cost tracking][u-cost-tracking] and [structured output][u-structured-output]. No matching module, type or table exists in `src/`.

## 4. Reuse inventory for `spec.md` §10.1

All 16 rows of the `spec.md` table exist at the pin.

| Row | Upstream path | Exists | Size | Direct tests | Label | Planned treatment |
|---|---|---|---|---|---|---|
| 1 | `src/ledger.ts` | Yes | 338 lines | 5 in one file | Adapt | Run-wide tables with idempotent writes |
| 2 | `src/types.ts` | Yes | 414 lines | None dedicated. 18 test files import it. | Adapt | Keep the local contract types. Add only missing fields. |
| 3 | `src/explanation.ts` | Yes | 310 lines | None. Reached indirectly by 6 test files. | Adapt | Small incremental card payloads |
| 4 | `src/fanout.ts` | Yes | 170 lines | 9 | Adapt | Remove the barrier in the new harness |
| 5 | `src/adversarial-resolution.ts` | Yes | 178 lines | 6, plus 9 in the fan-out tests | Adapt | Decision provider, then model escalation |
| 6 | `src/tools/verify-claims.ts` | Yes | 922 lines | 57 in 3 files | Adapt | Stable citation identifiers, decision provider |
| 7 | `src/survey-merge.ts`, `src/survey-prose.ts` | Yes | 310 and 105 lines | 9 and 8 | Adapt | Keep the merge. Move the model call behind the provider interface. |
| 8 | `src/service/research-service.ts`, `src/api/` | Yes | 408 lines, and 7 files with 1,127 lines | 10, 2 and 7 | Keep | The contract in section 6 |
| 9 | `src/service/research-events.ts` | Yes | 76 lines | None dedicated | Adapt | Per-run sequence, finding and report events |
| 10 | `src/event-bus.ts` | Yes | 112 lines | 5, plus 16 indirect | Keep | Optional. Local telemetry only. |
| 11 | `src/durable-turns.ts` | Yes | 391 lines | 18, plus 16 indirect | Keep | Legacy agent loop only |
| 12 | `src/tools/prefetch.ts`, `src/tools/scout.ts` | Yes | 257 and 235 lines | 12 and 4 | Adapt | Excerpt-first search adapters |
| 13 | `src/pdf.ts`, `src/code-adapter.ts` | Yes | 114 and 154 lines | 13, and 16 in 4 files | Reference only | Page locations in extraction. Data-only executor. |
| 14 | `src/steel-client.ts`, `src/browse-cache.ts` | Yes | 577 and 204 lines | 12, 27 and 4 | Keep | Public browser fallback and cache |
| 15 | `src/campaign.ts` | Yes | 782 lines | 10 | Keep | Legacy harness. Not needed for Fast research in V1. |
| 16 | `eval/`, `tests/` | Yes | 461 files, and 59 files | 125 Python tests, 566 TypeScript declarations | Keep | Datasets from the publishers. Code and stored outputs: reference only until T003. |

### Row 1: `src/ledger.ts`

- **Contains.** Six functions and one input type for an in-memory ledger. The first four [create the ledger, set required claims, record claims and merge][u-ledger]. The last two [find supporting excerpts and convert the ledger to notes][u-ledger-tail]. The file imports types only. It reads the clock for the age of a source. The agent tool that writes to the ledger is in another file, `src/tools/record-claims.ts`.
- A claim is identified by its normalized text: trimmed, whitespace collapsed, lowercased. [L207-L223][u-ledger-identity]
- Each recorded entry adds one evidence row, one excerpt row and one link row. Identifiers are position counters, for example `claim-3`.
- Status: `refuted`, `contested`, `supported` or `open`. [L264-L272][u-ledger-status]
- Confidence is low without support or with a contradiction. It is high with two or more independent sources of a primary or secondary tier. The newest publication must then be at most 5 years old. It is low for forum or unreliable tiers. Else it is medium. [L274-L289][u-ledger-confidence]
- Independence: the same normalized excerpt longer than 40 characters counts once on all hosts. Else the host counts. [L312-L319][u-ledger-independence]
- Coverage of a required claim: `contradicted`, `answered` or `open`. [L249-L262][u-ledger-coverage]
- **Tests.** [tests/ledger-merge.test.ts][u-t-ledger-merge] has 5 tests. They cover an empty merge, a copy of one input and dedup across agents with corroboration. They also cover distinct claims and the union of required claims.
- **Gaps.** No persistence and no concurrency control. A replayed entry adds duplicate evidence and link rows. Status and corroboration do not change. Confidence depends on the current date. The link relation is one Boolean. The ledger and its agent tool do not check that an excerpt occurs in the captured content. [ledger.ts L71-L74][u-ledger-record] · [record-claims.ts L69-L74][u-record-claims-tool]
- **Planned treatment: adapt.** Keep the semantics above and the five merge cases as the behavior to reproduce. Write the ledger as run-wide tables with idempotent writes (T011). Add a check of each excerpt against the captured content (T011 acceptance 6).

### Row 2: `src/types.ts`

- **Contains.** The research, evidence and explanation types. [L128-L268][u-types] · [L344-L414][u-types-explanation] They cover the ledger with its claim, evidence, excerpt and link. They also cover the required claim, the explanation model and the view specifications. Further types are the notes, the plan, the answer hypotheses and the verification snapshot.
- Also the depth table. Quick has 2 iterations and 20 sources. Standard has 5 and 50. Deep has 10 and 80. The limits are 8 excerpts per note and 240 characters per excerpt.
- **Tests.** No dedicated test file. 18 test files import the types.
- **Gaps.** The result type holds agent messages of one provider SDK. [L382-L398][u-types-result] So the file is tied to that SDK. There is no source snapshot type, no canonical Uniform Resource Locator (URL), no content hash and no capture time. There are no passage offsets or page numbers. A claim has no version and no run identifier.
- **Local state.** The repository has independent contract types in `src/research/evidence/index.ts` and `src/research/runs/index.ts`. They add `SourceSnapshot`, `EvidencePassage` and a link relation with three values.
- **Planned treatment: adapt.** Keep the local contract types. Add only fields that the upstream concepts show as missing.

### Row 3: `src/explanation.ts`

- **Contains.** One export, `buildExplanationModel`. [L173-L310][u-explanation] It builds one typed model at the end of a run. The inputs are the report, the notes, the mode, an optional verification result and page titles.
- It reads the report as Markdown. The first paragraph under the analysis heading becomes the answer summary.
- In extraction mode, a Markdown table under an evidence table heading becomes a typed table view. Each row lists its missing fields.
- It imports the sources-section parser from `src/tools/verify-claims.ts`.
- **Tests.** None dedicated. The agent, agent-events, API, campaign, research-service and timeout tests reach it indirectly.
- **Gaps.** It is one full product built after the report. It derives claims from the final text and from notes, not from a ledger. Identifiers are position counters.
- **Planned treatment: adapt.** Reuse the typed ideas: source, evidence, excerpt, claim, uncertainty and view specification. Derive small incremental card payloads from the evidence tables, as `spec.md` §6.1 requires.

### Row 4: `src/fanout.ts`

- **Contains.** `interpretationsToAngles` maps planner interpretations to search angles, capped at the width. One literal angle is the fallback. [L37-L95][u-fanout-angles] Each angle instruction forbids self-rejection. It also adds keyword-based source-class hints.
- `runRedundantFanout` waits for all angles. [L117-L170][u-fanout-run] It then merges the ledgers and ranks the answer hypotheses. It decides on a second-stage escalation, resolves the answers by vote and builds the carry-forward synthesis input.
- **Tests.** [tests/fanout.test.ts][u-t-fanout] has 9 tests: angle mapping, cap, fallback, hints, pooling of ledgers, escalation and a failed worker.
- **Gaps.** The first stage waits for every worker. It drops failed workers. No result reaches a caller before the barrier. The width comes from an environment variable from 1 to 8. [src/config.ts L102-L118][u-config-fanout]
- **Planned treatment: adapt.** Keep redundant angles, hypothesis ranking and the carry-forward of refuted answers. Remove the barrier in the new harness (`spec.md` §4.3).

### Row 5: `src/adversarial-resolution.ts`

- **Contains.** `resolveAnswerClaims` collects skeptic votes for each answer hypothesis. [L70-L112][u-adversarial] Defaults: 3 votes, 2 refutations required, concurrency 4, timeout 30 seconds. [L15-L21][u-adversarial-const]
- A voter error is an abstention. A hypothesis is refuted only with enough valid votes and enough dissents. Every hypothesis stays in the result with its verdict.
- The default voter calls the Pi SDK with the utility model. It asks for a JavaScript Object Notation (JSON) answer of at most 256 tokens. [L134-L178][u-adversarial-voter]
- **Tests.** [tests/adversarial-resolution.test.ts][u-t-adversarial] has 6 tests. They cover: quorum refutes, 3 of 3 survive, one dissent is not enough, errors abstain, hypotheses are retained.
- **Gaps.** The default voter is tied to one SDK. There is no escalation to a stronger model. Upstream does not measure the accuracy of the vote.
- **Planned treatment: adapt.** Move the voter behind the decision provider. Add escalation to the research model. Validate the accuracy before the vote replaces a judge (`spec.md` §10.1).

### Row 6: `src/tools/verify-claims.ts`

- **Contains.** Citation parsing. [L107-L220][u-verify-parse] The sources list maps numbers to URLs. Citation groups become claims. A group of adjacent markers in one sentence is one claim. The claim is supported when any cited source backs it.
- A section of 20 or more words without a numeric marker becomes one unsupported claim. This rule applies when the report has at least one citation.
- Excerpt lookup for each cited URL, with a fallback to excerpts captured during browsing.
- `verifyClaims` makes a first pass against the excerpts. [L368-L587][u-verify-run] Then comes an adversarial refuter pass in the pass-rate band from 0.7 to 0.8. Then comes an external contradiction check for strong claims in that band.
- Errors in the refuter and the contradiction check are abstentions. An error in the first pass counts as unsupported.
- A rewrite decision and rewrite steering text. [L757-L922][u-verify-rewrite] Constants: [L9-L41][u-verify-const].
- **Tests.** 57 tests in 3 files: [parsing and first pass][u-t-verify] (42), [contradiction check][u-t-verify-contradiction] (7), [refuter pass][u-t-verify-refuter] (8).
- **Gaps.** Claims are tied to numeric markers in the report text, not to stable citation identifiers. Excerpts have no offsets. A provider incident in the first pass lowers the pass rate and can cause a rewrite. The verifier prompts are upstream content for the license decision.
- **Planned treatment: adapt.** Keep the parsing and matching behavior as the reference. Use stable citation identifiers and the decision provider for the verifier.

### Row 7: `src/survey-merge.ts`, `src/survey-prose.ts`

- **Contains.** A deterministic merge of several survey reports without a model call. [mergeSurveyParts][u-survey-merge] parses the sections and sources of each report. It unions three tables by a normalized entity key. A shared row keeps the longer cell. It builds one source list and remaps every marker. Prose sections are concatenated with a label per report.
- `refineSurveyProse` makes one utility-model call per prose section. [L80-L105][u-survey-prose] It accepts the result only when it passes a length guard against collapsed output. Else the concatenation stays.
- **Tests.** [survey-merge][u-t-survey-merge] has 9 tests. [survey-prose][u-t-survey-prose] has 8 tests.
- **Gaps.** The section names are fixed strings that depend on the upstream survey prompt. The model call is tied to one SDK.
- **Planned treatment: adapt.** Keep the deterministic union, so that no survey row is lost. Move the model call behind the provider interface.

### Row 8: `src/service/research-service.ts`, `src/api/`

- **Contains.** The run service and the HTTP adapter. Section 6 describes the behavior.
- **Tests.** [tests/api.test.ts][u-t-api] has 10 tests with a fake service. [tests/research-service.test.ts][u-t-service] has 2 tests with module mocks. [tests/research-harness.test.ts][u-t-harness] has 7 tests. `server.ts` has no test.
- **Gaps.** Section 6.9 lists the behavior without a test. Section 6.10 lists the differences from the Deep Sprinter contract.
- **Planned treatment: keep.** Keep the fields, the ownership and the idempotency keys. Keep the RFC 9457 errors, the actions, the artifacts and the `after` parameter. Extend them as `spec.md` §8.3 requires.

### Row 9: `src/service/research-events.ts`

- **Contains.** One table, one append function and one list function. [Table][u-events-table] · [List][u-events-list]
- **Tests.** None dedicated. The API test replaces the list with a fake.
- **Gaps.** The identifier is a global `bigserial`. Only lifecycle events exist. There is no per-run sequence and no commit-order guarantee (`spec.md` §8.2).
- **Planned treatment: adapt.** Keep the `after` behavior at the HTTP boundary. Add per-run sequence numbers and the finding and report events.

### Row 10: `src/event-bus.ts`

- **Contains.** An in-process synchronous bus. Subscribers run in subscription order. A subscriber error is logged and does not stop the other subscribers. [L88-L112][u-event-bus] The event union covers progress, usage and verification. [L8-L57][u-event-bus-types]
- **Tests.** [tests/event-bus.test.ts][u-t-event-bus] has 5 tests. `tests/agent-events.test.ts` has 16 tests through the logging sink.
- **Gaps.** The bus lives in memory only. It cannot replay and cannot cross a process.
- **Planned treatment: keep, optional.** Use it for local telemetry only. Do not use it as the transport between workers.

### Row 11: `src/durable-turns.ts`

- **Contains.** Replay of checkpointed agent messages. [L21-L67][u-turns-replay] A logging sink with turn counts, usage totals and a heartbeat at each tool call. [L110-L277][u-turns-log] A short digest for each tool result. A state rebuild from the message log. [L385-L391][u-turns-rebuild]
- **Tests.** [tests/durable-turns.test.ts][u-t-turns] has 18 tests. `tests/agent-events.test.ts` has 16 tests.
- **Gaps.** The code stores one checkpoint step per agent message. It depends on the Absurd and Pi types. State is rebuilt from the conversation.
- **Planned treatment: keep for the legacy agent loop.** The new harness checkpoints structured work, not conversational turns (`spec.md` §10.1).

### Row 12: `src/tools/prefetch.ts`, `src/tools/scout.ts`

- **Contains.** `prefetch` searches all plan queries. It queues up to 2 page reads per query, with at most 10 parallel reads. It waits for all reads. [L159-L193][u-prefetch] `scout` runs one search and reads up to 5 new results. [L62-L185][u-scout]
- Both use `browseOne` behind them. [src/tools/browse.ts L80-L170][u-browse] A page of at most 10,000 characters is returned raw. A longer page is summarized by the utility model.
- The excerpts come from the summary or from a paragraph split of the raw page. Limits: 8 excerpts per URL and 240 characters each. [src/url-excerpts.ts L122-L139][u-url-excerpts]
- **Tests.** [tests/tools/prefetch.test.ts][u-t-prefetch] has 12 tests. [tests/tools/scout.test.ts][u-t-scout] has 4 tests.
- **Gaps.** The model receives summary text, not passages with offsets. Search is a scraped results page. A fixed block list removes some hosts, among them two large encyclopedia and discussion hosts.
- The parameter description of `scout` states a default of 3 reads. The constant is 5. [src/tools/scout.ts L26-L32][u-scout-default]
- **Planned treatment: adapt.** Keep the pipelined pattern of search and read. Replace search and read with excerpt-first adapters (`spec.md` §10.1).

### Row 13: `src/pdf.ts`, `src/code-adapter.ts`

- **Contains.** Portable Document Format (PDF) detection and text extraction with an injectable parser. [src/pdf.ts][u-pdf] The limits are 25 MB and a fetch timeout of 30 seconds. Extraction returns empty text on each failure.
- A sandbox for Python code with five host functions. Two of them are network functions. [Host functions][u-code-adapter-host] Limits: 20 seconds, 64 MB and 1,000,000 allocations. [L123-L127][u-code-adapter-limits]
- Two trusted adapters exist. One is for arXiv. One is for the Electronic Data Gathering, Analysis, and Retrieval (EDGAR) system. That system belongs to the United States Securities and Exchange Commission (SEC). [src/adapters][u-adapters] Tools let the agent run a trusted adapter or write a new one.
- Workers that read untrusted web content get no adapter tools. [src/service/research-executors.ts L311-L313][u-executors-quarantine]
- **Tests.** [tests/pdf.test.ts][u-t-pdf] has 13 tests. The sandbox has 16 tests in 4 files: code-adapter (2), edgar (7), use-adapter (4), write-adapter (3).
- **Gaps.** The extracted text loses page boundaries and offsets. The sandbox has network access. Deep Sprinter needs an empty host capability set.
- **Planned treatment: reference only.** Use both integrations as references. Extend extraction so that it keeps page locations. Build a data-only executor (`spec.md` §10.1).

### Row 14: `src/steel-client.ts`, `src/browse-cache.ts`

- **Contains.** Steel scrape and screenshot calls. Search reads a results page, with the order Bing, DuckDuckGo, Google. [L48-L65][u-steel-engines] The header comment of the file names a different order. [L1-L2][u-steel-header]
- Result extraction with a host block list. [L68-L112][u-steel-block]
- A relevance score from word overlap. An authority factor of 1.3 for primary hosts and 0.6 for explainer hosts. [L271-L343][u-steel-authority] A relevance gate. [L392-L413][u-steel-filter] A spam filter for query reflections. [L469][u-steel-spam] A junk filter for lookups. [L536-L551][u-steel-lookup]
- A PostgreSQL cache of read pages. The key is the task identifier and the URL. [Table][u-browse-cache-table] A row expires after 7 days.
- **Tests.** [tests/steel-client.test.ts][u-t-steel-client] has 12 tests. `tests/tools/search.test.ts` has 27 tests. [tests/browse-cache.test.ts][u-t-browse-cache] has 4 database tests. They run only with `RUN_DB_TESTS=1`.
- **Gaps.** Search depends on scraped results pages. The block list can remove sources that a task needs.
- **Planned treatment: keep as the public browser fallback.** Keep the cache where it fits (`spec.md` §10.1).

### Row 15: `src/campaign.ts`

- **Contains.** A loop of sequential research pulses. [Loop][u-campaign-loop] Six tables: campaigns, pulses, sources, notes, scores and artifacts. [Tables][u-campaign-tables]
- Budget stops: duration, tokens, cost, sources and a finalization reserve of 8 percent. [L129-L161][u-campaign-budget]
- A decision after each pulse: coverage, novelty, auditability and the next objective. The judge calls the agent model. On an error it falls back to a heuristic. [src/campaign-judge.ts L47-L160][u-campaign-judge]
- The final report concatenates the pulse reports, the notes, the sources and the decision history. [L711-L782][u-campaign-report]
- **Tests.** [tests/campaign.test.ts][u-t-campaign] has 10 tests: budget parsing, stop policy, usage merge and the heuristic judge. No test covers the loop, the evidence persistence or the report compilation.
- **Gaps.** Each pulse has one worker. The cost estimate is 0 when the price variables are unset. [L64-L75][u-campaign-cost] The final report is a concatenation.
- **Planned treatment: keep as a legacy harness.** It is not required for Fast research in V1 (`spec.md` §10.1).

### Row 16: `eval/`, `tests/`

- **Contains.** Section 7 describes `eval/`. `tests/` has 59 `vitest` files with 566 test declarations in 121 groups. [Configuration][u-vitest]
- **Tests.** The 566 declarations are the regression tests of this row. `eval/tests/` adds 125 evaluator tests. The distribution by area is below.
- The API tests set a fixed test key in the process environment. They need no real key.
- Test declarations by area:

| Area | Declarations |
|---|---|
| Agent loop and prompts | 82 |
| Agent tools, with 57 for claim verification | 154 |
| Evidence and reasoning | 99 |
| Retrieval and cache | 47 |
| Durability and command line | 61 |
| Classification, clarification and planning | 40 |
| API and service | 28 |
| Documents and code sandbox | 22 |
| Survey merge | 17 |
| Campaign | 10 |
| Verification display | 6 |

- Database blocks in three files run only with `RUN_DB_TESTS=1`: lease, browse cache and verification display.
- **Planned treatment: keep the datasets. The rest waits for T003.** Use DRACO and ResearchRubrics from their publishers. After T003, reuse the evaluator code and the regression tests that `spec.md` §10.1 names. Until then, use the stored results as numbers to read in place.

## 5. Files named in `spec.md` §10.2

| Path | Size | Tests | Plan |
|---|---|---|---|
| `src/service/research-harness.ts` | 114 lines | 7 | Extend with the `massively_parallel` type. [Type and selection][u-harness-types] |
| `src/service/research-executors.ts` | 645 lines | None dedicated | Register the new executor. Replace the queue and worker per task with shared pools. |
| `docs/proposals/evidence-bundles.md` | 1,093 lines | None. It is a proposal. | Reference only. |

`research-executors.ts` facts for the new harness:

- A registry maps six executable harness types to an executor. [L603-L618][u-executors-registry]
- Each unit of work creates one queue and one worker with concurrency 1. The worker closes after the task. [L68-L141][u-executors-task]
- Team harnesses wait for all workers before the synthesis step. [L288-L339][u-executors-team] A completeness critic then stores its result as an artifact only.
- Artifact kinds: one report per role, `final-report` and `completeness-critique`.

The evidence bundle proposal is not implemented. It describes:

- A source snapshot with a canonical URL, a capture time, a capture actor and a hash for each content form.
- Excerpt records with a text hash and optional ranges. Also facts, claims, reasoning steps, uncertainties and provenance events.
- One deterministic JSON document with three hashes, four new tables and a recorder interface.

`spec.md` §10.1 uses it as a design reference for provenance. The `source_snapshots` and `evidence_passages` tables in `spec.md` §8.1 cover the same need.

Further reference documents: [architecture][u-architecture], [improvement assessment][u-improvements], [cost tracking][u-cost-tracking], [structured output][u-structured-output].

## 6. Upstream `/v1` API

The API lives in seven files under `src/api/` (1,127 lines) and in `src/service/`. [routes.ts][u-routes] holds the transport logic: authentication, parsing, validation, service calls and responses.

### 6.1 Endpoints

| Method | Path | Result | Notes |
|---|---|---|---|
| GET | `/v1/openapi.json` | OpenAPI 3.1.0 document | Served before the authentication check |
| POST | `/v1/research-runs` | 202, run, `Location`, `Retry-After: 5` | `Location` is the relative run path |
| GET | `/v1/research-runs` | `{ data: Run[] }` | Query `limit` only. No cursor. Newest first. |
| GET | `/v1/research-runs/{id}` | Run | |
| GET | `/v1/research-runs/{id}/report` | `{ id, status, report, links }` | `report` can be `null` |
| GET | `/v1/research-runs/{id}/pulses` | `{ data }` | The pulses of a campaign run and its tasks. For other runs, the tasks. |
| GET | `/v1/research-runs/{id}/tasks` | `{ data }` | |
| GET | `/v1/research-runs/{id}/artifacts` | `{ data }` | |
| GET | `/v1/research-runs/{id}/events` | `{ data: Event[] }` | Query `after` and `limit`. See 6.7. |
| POST | `/v1/research-runs/{id}/actions/pause` | 200, run | |
| POST | `/v1/research-runs/{id}/actions/resume` | 202, run, `Location`, `Retry-After` | |
| POST | `/v1/research-runs/{id}/actions/finalize` | 200, `{ id, status, report, links }` | |
| POST | `/v1/research-runs/{id}/actions/cancel` | 200, run | |

- A path that does not start with `v1` gets 400 with the detail `Unknown API version`. Upstream has no `/healthz`.
- An unknown path below `/v1` gets 400 with the detail `Route not found`. It does not get 404. [routes.ts L151][u-routes-notfound]
- Upstream has no `/v1/capabilities`, `/sources` or `/stream`. It has no `DELETE`.
- The OpenAPI document has the same 12 paths. [openapi.ts][u-openapi] A test checks that the served document equals `docs/api/openapi.json`.

### 6.2 Authentication and ownership

| Case | Result |
|---|---|
| No key configured, and `NODE_ENV` is not `production` | Open. The principal is `ownerId: "default"`. |
| No key configured in `production` | 401 |
| `Authorization: Bearer <key>` equals `DURABLE_RESEARCHER_API_KEY` | The principal is `ownerId: "default"`. |
| Other or missing bearer value | 401 |

- One shared key serves all callers. The comparison is a plain string comparison. [auth.ts L10-L23][u-auth]
- Upstream maps the authenticated principal to one application identity. T015 acceptance 9 needs this mapping:
  1. `requireApiPrincipal` returns one principal type: `{ ownerId: "default" }`.
  2. The bearer key selects between an open setup and a key check. It does not select an owner.
  3. The route passes `principal.ownerId` as the `ownerId` argument of each service call.
  4. The service writes `ownerId` to `research_runs.owner_id`. Each run query filters on that column. [Example][u-service-fetch]
  5. The key, a user name and a tenant are not stored. Upstream has no table for users or tenants.
- `ownerId` has the default `"default"` in each service method. The run table has the column default `'default'`. [L68-L89][u-service-table]
- The task, event and artifact tables have no owner column. The service loads the owned run before it reads them. A foreign owner gets 404 `not_found`. So the API hides the resource.

### 6.3 Request fields

Validation is in `validateCreateResearchRunRequest`. [schemas.ts L77-L138][u-schemas-request]

| Field | Required | Values | Rule |
|---|---|---|---|
| `topic` | Yes | string | Trimmed. Must not be empty. |
| `depth` | No | `quick`, `standard`, `deep` | |
| `pulseDepth` | No | `quick`, `standard`, `deep` | |
| `mode` | No | `lookup`, `extraction`, `synthesis`, `survey` | |
| `budgets.maxDurationMs` | No | integer | Positive |
| `budgets.maxTokens` | No | integer | Positive |
| `budgets.maxCostUsd` | No | number | Positive |
| `budgets.maxSources` | No | integer | Positive |
| `budgets.finalizationReserveRatio` | No | number | Positive |
| `pulseMaxSources` | No | integer | Positive |
| `optimizeFor` | No | `quality`, `latency`, `cost`, `balanced` | |
| `harness` | No | object with `type` | See 6.4. |
| `clarify` | No | string | |
| `stopWhenGoalMet` | No | Boolean | |
| `stopWhenExhaustedSources` | No | Boolean | |

- The validator ignores unknown fields at the top level. The published OpenAPI schema has `additionalProperties: false`. [openapi.ts L297-L315][u-openapi-request] The two disagree.
- The harness parser copies only the known fields of each harness type. [schemas.ts L40-L75][u-schemas-harness]
- The validator adds a derived field `selectedHarness` to the stored parameters.
- Order of checks for a create request. First the media type (415). Then the JSON syntax (400). Then the body validation (400). Then the `Idempotency-Key` header (400). [routes.ts L21-L37][u-routes-read] · [L64-L77][u-routes-create]
- The `after` and `limit` parsers use `parseInt`. A value with a numeric prefix passes, for example `after=12x`. No upstream test covers this.

Budget enforcement:

- `budgets.maxDurationMs` and `budgets.maxCostUsd` are validated and stored. Only the campaign code reads them. No other harness enforces these two budgets.
- The other harnesses get their time limit from the `MAX_DURATION` variable or from depth defaults. The defaults are quick 20 minutes, standard 30 minutes and deep 60 minutes. [config.ts L65-L93][u-config-duration]
- The cost estimate is 0 when the four price variables are unset. [campaign.ts L64-L75][u-campaign-cost]

### 6.4 Harness types and the default harness

| `harness.type` | Extra fields with defaults | Has an executor |
|---|---|---|
| `auto` | None | No. Resolves to one type below. |
| `single_agent` | None | Yes |
| `campaign_pulses` | None | Yes |
| `fixed_team` | `agents` (5), `perAgentTokenLimit`, `totalTokenLimit` | Yes |
| `async_subagents` | `maxSubagents` (5), `perSubagentTokenLimit`, `totalTokenLimit` | Yes |
| `orchestrator_blocking_subagents` | Same fields as `async_subagents` | Yes |
| `redundant_fanout` | `width` (4), `perWorkerTokenLimit`, `totalTokenLimit` | Yes |

- An unknown `harness.type` gets 400 with the detail `harness.type is invalid`.
- Upstream has no case for a known type that a deployment cannot run. Each known type has an executor.
- The limits are optional positive integers.
- The upstream README lists five executable types and `auto`. It omits `redundant_fanout`. [README L143-L150][u-readme-harness]

Default selection in `selectHarness`. [research-harness.ts L56-L82][u-harness-select]

| Request | Selected harness |
|---|---|
| A type other than `auto` | That type |
| `optimizeFor: "quality"` | `redundant_fanout` with width 4 |
| `optimizeFor: "cost"` | `single_agent` |
| `optimizeFor: "latency"` | `fixed_team` with 5 agents |
| `optimizeFor: "balanced"` or omitted, with `depth: "deep"` passed to the selector | `redundant_fanout` with width 4 |
| `optimizeFor: "balanced"` or omitted, other depths | `campaign_pulses` |

**The default harness through HTTP is `campaign_pulses`, for every depth.**

- The validator calls the selector without `depth`. [schemas.ts L112][u-schemas-select] The service keeps that result.
- The deep case of the selector applies only to direct calls of the service.
- The API test for a quick create request confirms `campaign_pulses`. [tests/api.test.ts L90-L133][u-t-api-default] The selector test covers the deep case without HTTP. [tests/research-harness.test.ts L26-L31][u-t-harness-deep]
- So a client that sends only `topic` gets a campaign with sequential pulses. That is the slowest upstream harness.

### 6.5 Idempotency keys

| Rule | Upstream behavior |
|---|---|
| Header | `Idempotency-Key`. Required for create. Trimmed. At least 8 characters. Else 400. |
| Scope | Owner and key. The table has `UNIQUE (owner_id, idempotency_key)`. |
| Request hash | SHA-256 over the normalized parameters as canonical JSON. Object keys are sorted. Undefined fields are dropped. [L91-L107][u-service-hash] |
| New key | The run is inserted with status `queued`. An event `run.created` is written. |
| Same key and same hash | The existing run is returned. No new row. |
| Same key and different hash | 409 `conflict`. |
| Expiry | None. The key lives as long as the run. |

- The hash covers the normalized parameters, with the derived `selectedHarness`. Two requests with the same meaning can hash differently. One example is an omitted `harness` and `harness: {type: "auto"}`.
- The route starts the run in the background after `createRun`. It does this also for a replayed request. [routes.ts L64-L77][u-routes-create]
- `startRun` returns early only while the run is active in the same process. A replay for an inactive run sets the status to `running` and executes the run again. [research-service.ts L300-L331][u-service-start] This also applies to a completed or cancelled run. This is a static reading. No upstream test covers it.

### 6.6 RFC 9457 errors

RFC 9457 defines problem details for HTTP APIs. An RFC is a Request for Comments document.

| Code | Status | When |
|---|---|---|
| `bad_request` | 400 | Invalid field, missing key, unknown route, unknown API version |
| `unauthorized` | 401 | Missing or wrong bearer key |
| `not_found` | 404 | Unknown run, or run of another owner |
| `conflict` | 409 | Idempotency key reused with a different body |
| `unsupported_media_type` | 415 | `Content-Type` is not `application/json` |
| `internal_error` | 500 | Each other error |

- The body has the fields `type`, `title`, `status`, `detail` and `instance`. [responses.ts L28-L43][u-responses-problem]
- `type` is `https://durable-researcher.local/problems/<code>`.
- `title` is the code with spaces and initial capitals, for example `Not Found`.
- `instance` is the request path. The content type is `application/problem+json`.
- An unknown error returns the raw error message as `detail`.
- A wrong method returns 405 with an `Allow` header. The body uses the type and the title of `bad_request`. [responses.ts L45-L59][u-responses-405]
- The OpenAPI document lists 400, 401, 404 and 409. It does not list 405 and 415.

### 6.7 `after` event paging

| Item | Upstream behavior |
|---|---|
| Table | `research_run_events` with `id bigserial`, `run_id`, `type`, `payload jsonb` and `created_at` |
| Query | Rows of the run with `id` greater than the cursor, in ascending order, up to the limit |
| `after` | Event identifier. Exclusive lower bound. Non-negative integer, else 400. Omitted or empty means 0. |
| `limit` | Integer from 1 to 100. Default 20. Else 400. |
| Response | `{ data: [{ id, runId, type, payload, createdAt }] }` |
| Next cursor | None. The client passes the identifier of the last event. |

- [Table definition][u-events-table] · [List function][u-events-list] · [Parsers][u-schemas-limit]
- `after` compares a global sequence. The identifiers of one run are not contiguous.
- Upstream writes lifecycle events only: `run.created`, `run.campaign_linked`, `run.<status>` and `run.start_failed`. Upstream has no finding or report event.
- The response for a foreign owner is 404, because the service loads the run first.

### 6.8 Run lifecycle and storage

- Statuses: `queued`, `running`, `paused`, `finalizing`, `completed`, `failed` and `cancelled`. [research-runs.ts L7-L14][u-run-status] Upstream has no `partial` status.
- Run body: `id`, `kind`, `campaignId`, `status`, `topic`, `params`, `usage`, `createdAt`, `updatedAt`, `deadlineAt`, `stopReason` and `links`. [src/api/types.ts L56-L71][u-api-types-run] `links` has `self`, `report` and `pulses`.
- `usage` has `inputTokens`, `outputTokens`, `cacheReadTokens`, `estimatedCostUsd`, `sources` and `models`.
- Tables: `research_runs`, `research_run_tasks`, `research_run_events` and `research_run_artifacts`. The application creates them on first use with `CREATE TABLE IF NOT EXISTS`. The application has no migration files. The `db:init` script runs `absurdctl init`. That command initializes the schema of the durable runtime.
- Identifiers have the form `run_<uuid>` and `task_<uuid>`. UUID is a universally unique identifier.
- A status update with `preserveStopped` skips a run that is paused or cancelled. Cancel does not use this option. [L182-L203][u-service-status]
- Every harness accepts pause and resume at the service level. Pause sets `paused` and aborts the active execution. Resume sets `running` and starts the executor again. [L345-L368][u-service-actions]
- Resume does not check the prior status. It restarts each run that the owner can read.
- Only `campaign_pulses` continues from its saved state. Only its executor has `pause`, `resume` and `finalize`. [research-executors.ts L341-L395][u-executors-campaign] The other executors start a new task.
- The report is the latest `final-report` artifact, else the latest task report, else the campaign report. [L289-L298][u-service-report]
- Each unit of work creates one queue and one worker with concurrency 1. [research-executors.ts L68-L141][u-executors-task] The claim timeout is the depth limit plus 120 seconds.
- A comment there records an earlier incident. An expired claim made Absurd stop the worker process. The comment is not verified here.

### 6.9 What the upstream tests cover

| Test file | Tests | Covers |
|---|---|---|
| `tests/api.test.ts` | 10 | Document equality, 401 in production, create response, background start, missing key, body validation, `fixed_team`, invalid harness, read endpoints, cancel, 404 problem. The service is a fake. |
| `tests/research-service.test.ts` | 2 | Cancelled status survives a late executor. Ownership is checked before resume. The file skips when `vi.doMock` is absent. |
| `tests/research-harness.test.ts` | 7 | Default selection, goal mapping and validation |

Behavior without an upstream test:

- The 409 path of a reused key.
- `after` paging at the HTTP level, and the bounds of `limit`.
- The 405 and 415 responses.
- Unknown fields in the request body.
- The default harness for a deep request through HTTP.
- The replay that restarts an inactive run.
- Resume without a status check.
- The enforcement of the time and cost budgets.
- `server.ts`.

### 6.10 Differences from the Deep Sprinter contract

Tasks T009 and T015 keep the upstream field names and the `after` semantics (`spec.md` §8.3). `learnings.md` lists the differences. The list:

| Topic | Upstream | Deep Sprinter contract or local stub |
|---|---|---|
| `depth` values | `quick`, `standard`, `deep` | `quick` and `deep` (`spec.md` §8.3; T015 acceptance 11) |
| `optimizeFor` values | `quality`, `latency`, `cost`, `balanced` | `latency`, `balanced`, `quality`, with default `balanced` (`spec.md` §8.3) |
| Omitted `harness` | `campaign_pulses` for every depth | T009 documents the behavior |
| Harness that a deployment cannot run | Not a case upstream | A clear error (T009 acceptance 5) |
| Unknown request fields | The validator ignores them. The OpenAPI schema forbids them. | Not defined in `spec.md`. T009 publishes the schema. |
| Unknown `/v1` route | 400 `bad_request` | The same since T009: 400 `bad_request` (`badRequest('Route not found', ...)` in `src/api/router.ts`). At T006, the local stub returned a plain 404. |
| Problem `type` | `https://durable-researcher.local/problems/<code>` | The same since T009: `PROBLEM_TYPE_BASE` in `src/api/problems.ts` is that base, with the code of the error. At T006, the local stub returned `about:blank`. |
| Type of the 405 response | The type of `bad_request` | A stable type for each error class (T009 acceptance 3) |
| Run status values | `queued`, `running`, `paused`, `finalizing`, `completed`, `failed`, `cancelled` | `queued`, `researching`, `synthesizing`, `verifying`, `completed`, `partial`, `failed`, `cancelled` |
| Event cursor | Global event identifier | Per-run `seq` (`spec.md` §8.2) |
| Event types | Lifecycle only | Lifecycle, finding and report events (`spec.md` §8.2) |
| List runs | `limit` from 1 to 100, no cursor | Paginated (`spec.md` §8.3) |
| Pause and resume | Two actions. Resume does not check the prior status. | Not in the `spec.md` §8.3 table |
| `pulses`, `tasks`, `artifacts` | Three read endpoints | Not in the `spec.md` §8.3 table |
| `DELETE`, `capabilities`, `sources`, `stream` | Absent | Required (`spec.md` §8.3) |
| Replay of a create request | Restarts an inactive run | Actions are idempotent (`spec.md` §8.3) |
| Time and cost budgets per run | Stored, enforced for campaigns only | `maxCostUsd` and `maxWallClockMs` lower the server limits (`spec.md` §8.3) |
| Authentication | One shared key, one owner | An authenticated principal with an application identity (T015 acceptance 9) |

## 7. Upstream evaluation

### 7.1 Layout and commands

The evaluator is the Python project `bench` in `eval/`. It needs Python 3.11 or later and `uv`. [pyproject.toml][u-eval-pyproject]

- Code in `eval/src/bench/`, with line counts: `cli.py` 933, `judge.py` 1340, `scoreboard.py` 498, `compare.py` 485 and `data.py` 176. Also `score.py` 168, `report.py` 174, `golden.py` 151, `runner.py` 210 and `campaign_eval.py` 129.
- `eval/tests/`: 9 files with 125 test functions and no parameterized tests. The upstream evaluation README states that the tests make no model calls.
- [src/bench.ts][u-bench] (124 lines) is the Bun bridge between the runner and the agent.
- `eval/data/` holds the two datasets and the `modegolden` tasks.
- `eval/responses*`, `eval/results/`, `eval/reports/` and `eval/runs/` hold stored outputs.

Commands, run from `eval/`:

| Step | Command |
|---|---|
| Install | `uv sync --dev` |
| Tests | `uv run python -m pytest tests/ -v` |
| Download datasets | `uv run bench download {researchrubrics\|draco\|all}` |
| Generate reports | `uv run bench run {benchmark} [--depth quick] [--max-sources 10] [--concurrency 6] [--timeout 900] [--limit N] [--project-root ..]` |
| Judge | `uv run bench judge {benchmark} [--model M] [--concurrency 20] [--limit N] [--batch] [--yes]` |
| Score | `uv run bench score {benchmark}` |
| Report | `uv run bench report {benchmark} [--output PATH]` |
| Compare runs | `uv run bench compare {benchmark} --baseline DIR --candidate DIR --judge-model M [--out PATH]` |
| Scoreboard | `uv run bench scoreboard [--benchmark B] [--limit 20]` |
| Record a run | `uv run bench finalize {benchmark} --results-dir DIR --judge-model M` with more optional options |
| Run, judge and record | `uv run bench eval {benchmark} --results-dir DIR` |
| Golden set | `uv run bench golden` |

Commands of the TypeScript code, run from the repository root: `bun run typecheck`, `bun run test` and `bun run test:integration`. [package.json][u-package]

Permission from this inventory: the commands, formulas and file layouts above are behavior descriptions. T030 writes Deep Sprinter code from them until T003 permits the reuse of the evaluator code.

The upstream README files differ from the code in four places:

- The root README shows `bun test`. The script runs `vitest`. [README L322][u-readme-test]
- The evaluation README states a default of 1 for `--concurrency`. The code default is 6. [eval/README.md L58][u-eval-readme-concurrency] · [cli.py L97][u-eval-cli-default]
- The evaluation README states 122 tests. The tree has 125. [eval/README.md L156][u-eval-readme-tests]
- The evaluation README describes `data/` as downloaded and ignored by Git. The two dataset files are in the tree. [eval/README.md L145][u-eval-readme-data]

### 7.2 Behavior facts

Runner:

- Only the prompt reaches the research system. [cli.py L115-L124][u-eval-cli-limit]
- The runner calls `bun run src/bench.ts` with `--topic`, `--output`, `--usage-output`, `--depth` and `--max-sources`.
- `src/bench.ts` does not use `/v1`. It calls the application directly, creates one queue and starts one worker. It selects no harness, so it measures the single agent loop. [L55-L119][u-bench-main]
- `--limit` keeps the first N tasks of the dataset. No option selects tasks by identifier.
- A report is stored at `responses/{benchmark}/{task_id}.md`. Sidecars are `.usage.json` with tokens and `.meta.json` with mode and verification.
- Resume rule: a task is skipped only when the report is not empty and the usage sidecar exists. [runner.py L78-L92][u-eval-runner-skip]
- The runner sets `MAX_DURATION` to the timeout. It sets `BENCH_CACHE_KEY` to `{benchmark}:{task_id}`. [runner.py L98-L102][u-eval-runner-env] · [src/agent.ts L76-L81][u-agent-cachekey]
- The browse cache keeps these rows across runs. [browse-cache.ts L105-L150][u-browse-cache-cleanup] So a repeated benchmark run can read cached pages. Its latency and cost can be lower than the cost of a cold run.
- On a timeout, the runner stops waiting. It does not stop the child process. [runner.py L132-L141][u-eval-runner-timeout] This is a static reading.
- The runner has no budget control, apart from an estimate and a confirmation prompt.

Judge:

- The provider follows the model-name prefix. `gemini-` uses Google GenAI. `glm-` uses an OpenAI-compatible client at Z.ai. Each other name uses Anthropic. [judge.py L546-L554][u-eval-judge-provider]
- One request per criterion. Three retries. Stop after 5 consecutive rate-limit errors. An optional rate limit is available. [L668-L693][u-eval-judge-retry]
- A verdict record has `task_id`, `criterion_id`, `met`, `confidence`, `reasoning`, `tokens_used`, `model` and `duration_seconds`.
- Storage is `results/{benchmark}/{model}/{task_id}.jsonl`. The judge resumes by criterion identifier. [L936][u-eval-judge-path] The cache key ignores the report content, the rubric version and the judge settings.
- A malformed judge response becomes a saved verdict with `met=false`. A later run treats it as judged. [L242-L262][u-eval-judge-parse]
- Paper defaults: ResearchRubrics uses `gemini-2.5-pro-preview-06-05`. DRACO uses `gemini-3.1-pro-preview` with temperature 0.2 and low thinking. [cli.py L200-L212][u-eval-cli-defaults]
- Price tables exist for Gemini and Z.ai models only.
- Upstream states that the judge prompts are copies from the ResearchRubrics repository and from the DRACO paper. [L24-L27][u-eval-judge-prompts] · [L89-L92][u-eval-judge-prompts-2] They are upstream content for the license decision.

Scoring:

- ResearchRubrics: weighted compliance is the sum of weight times met, divided by the sum of the positive weights. It is not clamped. The unweighted pass rate is met divided by criteria. [score.py L51-L70][u-eval-score-rr]
- DRACO: the normalized score is the same ratio, clamped to the range from 0 to 1. A negative-weight criterion counts as passed when it is unmet. [L73-L114][u-eval-score-draco]
- A missing verdict counts as not met.
- `modegolden`: an expected answer is a match when it occurs in the report as a case-folded substring. Confidence values: low 0.33, medium 0.66, high 0.9. The Brier score is the square of the difference between the probability and the fully-correct indicator. [golden.py L60-L69][u-eval-golden]
- Compare: the intersection of the task identifiers. It reports per-task and per-section deltas. It reports win, loss or tie with an epsilon of 1e-6. [compare.py L14][u-eval-compare]
- Scoreboard: a SQLite database `runs/scoreboard.sqlite` and the Markdown table `runs/SCOREBOARD.md`.
- Report: summary statistics, usage from sidecars, a per-section table and the five lowest tasks. The per-domain block is an empty loop. [report.py L143-L148][u-eval-report]

### 7.3 `modegolden` set

Source: `eval/data/modegolden/tasks.jsonl`. It has 771 bytes. Its SHA-256 digest is `a1ee391adb53d83579b232cbd9158486d70a6021aa31181cf3c62f24d5e97e1b`. [File][u-modegolden]

| Task | Mode | Expected answers | Expected confidence |
|---|---|---|---|
| `lookup-001` | `lookup` | 1 | high |
| `extraction-001` | `extraction` | 2 | high |
| `survey-001` | `survey` | 3 | medium |
| `synthesis-001` | `synthesis` | 3 | medium |

- Each task has the keys `task_id`, `mode`, `prompt`, `expected_answers` and `expected_confidence`. The set has 9 expected answers.
- The prompts are placeholders about sample material. The expected answers are invented names. A web search cannot find them.
- Two expected strings of `extraction-001` and two of `synthesis-001` occur in their own prompt. The substring scorer can match them without evidence.
- The loader reads the set for the shared runner, which calls the real agent loop. [data.py L126-L135][u-eval-data-golden] So "deterministic" describes the answer key, not the run.
- The set needs paid model calls and search calls. Upstream has no fixture provider and no replay of saved outputs.
- When a report states no confidence, the scorer uses the expected confidence. The calibration score then cannot show that the report omitted the confidence.
- No stored `modegolden` report or verdict exists.

Consequence for T030: the four Deep Sprinter fixture cases need new content and a fixture provider path. The upstream file can serve as a pattern for the format only.

### 7.4 Stored outputs

| Folder | Content | Count |
|---|---|---|
| `eval/responses/draco` | Reports | 100 |
| `eval/responses/researchrubrics` | Reports | 101 |
| `eval/responses-baseline-5/draco` | Reports. Byte-identical to the same tasks in `eval/responses/draco`. | 5 |
| `eval/responses-v2-quick/draco` | Reports with different text, with `.usage.json` | 5 and 5 |
| `eval/results/draco/claude-haiku-4-5-20251001` | Verdict files | 100 |
| `eval/results/draco/gemini-3.1-pro-preview` | Verdict files for dataset rows 0 to 9 | 10 |
| `eval/results/researchrubrics/gemini-2.5-pro` | Verdict files for dataset rows 0 to 29 | 30 |
| `eval/results/researchrubrics/glm-5.1` | Verdict files for dataset rows 0 to 67. One file has 20 of 21 lines. | 68 |
| `eval/reports/preliminary-2026-04-10.md` | Preliminary report | 1 |
| `eval/runs/SCOREBOARD.md` | Scoreboard with one row | 1 |

- The two dataset files are in the tree. They have the same SHA-256 digests as the snapshots in `/notes/deep-sprinter-benchmarks.md`. [DRACO][u-eval-data-draco] has 100 rows and the digest `e35bfe78cd827fa1d541b79fbc7bc7b91966d3227d8742c83e99d26d4ac4679a`. [ResearchRubrics][u-eval-data-rr] has 101 rows and the digest `ea2023d03953b70ba4a2f7f1fe490b434f18cec26c4fdb48acc0e3edf3d8edfb`.
- No `.meta.json` sidecar is stored. The mode that the classifier selected for each stored report is not recorded.
- The upstream evaluation README states the configuration of the stored reports. The agent is `zai:glm-5.1` with high reasoning. The depth is `quick`, with at most 10 sources. [eval/README.md L158-L168][u-eval-readme-runs]
- The preliminary report records a judge swing of 22 points between Claude Haiku and Gemini on the same DRACO reports. It records an average latency near 650 seconds. [Report][u-eval-prelim]
- The scoreboard row is from a dirty tree at another commit. It stores no wall time and no cost. [Scoreboard][u-eval-scoreboard]
- The README table states 101 ResearchRubrics tasks with a mean of 0.598 under `gemini-2.5-pro`. Only 30 verdict files exist for that judge. The stored files cannot reproduce that number.

Rescoring of all stored verdicts, with the formulas in 7.2:

| Set | Judge | Tasks | Score | Pass rate |
|---|---|---|---|---|
| DRACO | `claude-haiku-4-5-20251001` | 100 | 0.6939 | 0.7300 |
| DRACO | `gemini-3.1-pro-preview` | 10 | 0.4714 | 0.5023 |
| ResearchRubrics | `gemini-2.5-pro` | 30 | 0.6069 weighted | 0.5510 unweighted |
| ResearchRubrics | `glm-5.1` | 68 | 0.4275 weighted | 0.3954 unweighted |

The first three rows equal the numbers in `spec.md` §13.2 and in `learnings.md`.

- Ten stored verdicts are parse failures. Each has `met=false`, a confidence of 0 and a reasoning text that starts with `Failed to parse judge response`. Nine are in the `glm-5.1` set. One is in the `gemini-2.5-pro` set, at dataset row 27. Its response text starts with `{"verdict": "Satisfied", "score": 1.0`. The totals above count these criteria as not met. None of the 12 development tasks has such a verdict.

### 7.5 Stored baseline for the 12 development tasks

All 12 tasks have a stored report in `eval/responses/{benchmark}/{task_id}.md`. The scores come from the stored verdict files. Haiku is `claude-haiku-4-5-20251001`. Gemini 3.1 is `gemini-3.1-pro-preview`. Gemini 2.5 is `gemini-2.5-pro`. Row is the position of the task in the dataset file at the pin. The first row has the number 0.

DRACO tasks. Each cell is the normalized score and the pass rate.

| Task | Row | Coverage label | Domain | Criteria | Haiku | Gemini 3.1 |
|---|---|---|---|---|---|---|
| `0c2c668a-c3bf-41af-93c9-b5614ff63508` | 0 | Compare research methods | Academic | 53 | 0.9102 / 0.9245 | 0.6658 / 0.6981 |
| `a78eed67-ebe3-425e-a467-d54ee8949c8b` | 1 | Analyze a financial portfolio | Finance | 38 | 0.2492 / 0.3158 | 0.1812 / 0.2368 |
| `f6de7687-7cff-4f68-93ea-f632bf6266af` | 2 | Compare industrial products | Shopping and product comparison | 45 | 0.8753 / 0.8889 | 0.5903 / 0.5778 |
| `f0bed5aa-f7c4-4013-8d0c-10ffebeaf300` | 3 | Analyze financial figures | Finance | 49 | 0.2463 / 0.3061 | 0.1724 / 0.2449 |
| `e1f2c310-d311-49da-b0e4-ee855603469d` | 4 | Compare technical options | Technology | 23 | 0.9115 / 0.9565 | 0.4956 / 0.5217 |
| `c66a5c80-df51-4914-88dd-8b08aff7380c` | 16 | Find a specific historical fact | Needle in a haystack | 33 | 0.8814 / 0.9091 | None stored |
| `aca95495-b0fe-4330-90fc-d2fd1e2c709e` | 17 | Research enterprise interface design | User experience (UX) design | 42 | 0.8217 / 0.8333 | None stored |
| `3b5505fb-dab6-44cb-9a14-746b1cd82d25` | 38 | Find listing rules in primary sources | Law | 44 | 0.5120 / 0.5455 | None stored |
| Mean | | | | | 0.6759 for 8 tasks | 0.4211 for 5 tasks |

ResearchRubrics tasks. Each cell is the weighted compliance and the unweighted pass rate.

| Task | Row | Coverage label | Axis | Criteria | Gemini 2.5 | GLM 5.1 |
|---|---|---|---|---|---|---|
| `6847465956a0f6376a6054d0` | 3 | Synthesize historical evidence | Historical analysis | 34 | 0.5378 / 0.4706 | 0.4538 / 0.4118 |
| `6847465956a0f6376a60542a` | 4 | Plan a software architecture | Technical documentation | 27 | 0.5056 / 0.5185 | 0.4719 / 0.3704 |
| `6847465956a0f6376a6053bb` | 14 | Synthesize quantitative research | Science, technology, engineering and mathematics (STEM) | 24 | 0.8041 / 0.7500 | 0.7629 / 0.7083 |
| `684397d188c1deceb49af31a` | 30 | Compare research on interaction methods | Technical documentation | 24 | None stored | 0.3125 / 0.3750 |
| Mean | | | | | 0.6158 for 3 tasks | 0.5003 for 4 tasks |

The coverage labels are the short descriptions in `/notes/deep-sprinter-benchmarks.md`. The domains and axes are dataset fields.

Stored files for each task:

- All 12 tasks: one report in `eval/responses/`.
- The first five DRACO tasks: a second copy in `responses-baseline-5`. It is identical. A third report with a usage sidecar is in `responses-v2-quick`.

Usage of the third reports. The model is `glm-5.1`.

| Task | Input tokens | Output tokens | Cache-read tokens |
|---|---|---|---|
| `0c2c668a-c3bf-41af-93c9-b5614ff63508` | 7,438 | 4,125 | 12,928 |
| `a78eed67-ebe3-425e-a467-d54ee8949c8b` | 11,808 | 6,831 | 15,104 |
| `f6de7687-7cff-4f68-93ea-f632bf6266af` | 13,840 | 5,647 | 15,040 |
| `f0bed5aa-f7c4-4013-8d0c-10ffebeaf300` | 20,660 | 8,590 | 43,584 |
| `e1f2c310-d311-49da-b0e4-ee855603469d` | 8,085 | 5,238 | 9,408 |

Stored verdicts outside the 12 development tasks, for the held-out set of T030 acceptance 5:

| Set | Judge | Tasks with a stored verdict |
|---|---|---|
| DRACO | `claude-haiku-4-5-20251001` | 92 |
| DRACO | `gemini-3.1-pro-preview` | 5 |
| ResearchRubrics | `gemini-2.5-pro` | 27 |
| ResearchRubrics | `glm-5.1` | 64 |

Limits of this baseline:

- The scores are a quality reference only. The reports come from the single agent loop at depth `quick`. They do not come from a `/v1` harness.
- No per-task latency is stored. The five sidecars above are the only usage data.
- `glm-5.1` judged reports that `glm-5.1` wrote. Those verdicts come from the same model family. They are not a cross-family reference.
- Three of the eight DRACO tasks have no Gemini 3.1 verdict. One of the four ResearchRubrics tasks, row 30, has no Gemini 2.5 verdict.
- The reports and verdicts are upstream content. Use the numbers and read the files in place (T003).

### 7.6 How the numbers were produced

1. Read the dataset row of each task. Built the ordered list of criteria.
2. Read each verdict file. Mapped `met` by criterion identifier.
3. Applied the two formulas in 7.2.
4. Compared the totals with `spec.md` §13.2 and `learnings.md`. All totals are equal.
5. Counted the verdict files, the reports and the sidecars in each folder.

The script for these steps is not part of the repository. T030 implements scoring with the evaluator.

### 7.7 Gaps for the Deep Sprinter evaluation

| Gap | Effect | Task |
|---|---|---|
| `modegolden` has no fixture path | The check for each change needs new fixture cases and a fixture provider | T030 |
| The downloader sets no dataset revision | The manifest must pin the revision and the checksum | T030 |
| No task selection by identifier | The runner must select the 12 tasks by identifier | T030, T031 |
| The child process survives a timeout | A timed-out task can continue to spend | T031 |
| The benchmark cache key persists across runs | A warm run reports lower latency and cost | T031, T032 |
| No batch budget | The runner must add one | T031 |
| A malformed judge response is cached as unmet | One parse error lowers the score from then on | T043 |
| The verdict cache ignores report content and judge settings | A new judge needs a new cache key | T043 |
| No cross-family verdicts for the stored baseline | The judge bias is unknown | T043 |
| No latency per task | T032 must measure latency | T032 |
| Price tables for two providers only | The cost of other judges must come from the provider | T043 |

## 8. Limits of this check

- Static reading only. I did not run the upstream tests or the evaluator for this inventory. `learnings.md` records an earlier run of the 125 evaluator tests.
- Section 6.9 lists the behavior without an upstream test.
- I did not verify the statements in upstream comments, for example the incident comment in `research-executors.ts`.
- I did not read the other branches, the issues or the pull requests of the upstream repository.
- Counts are valid for the pinned revision only.

## 9. Open questions

- Which upstream tests can Deep Sprinter reuse after T003? The candidates are the 5 merge tests, the 7 harness tests and the 10 API tests.
- The upstream judge prompts state that they are copies from the ResearchRubrics repository and the DRACO paper. Can Deep Sprinter take them from those sources? (T003)
- Does the API continue to accept the `standard` depth and the `cost` goal for legacy harnesses? (T009)
- Does the API keep the upstream status value `running` for a run at work? Or do the new phase names replace it at the HTTP boundary? (T009)
- Is the replay that restarts an inactive run a behavior to keep, or a defect to fix and list? (T009)
- Which harness is the legacy baseline for paired runs: the single agent loop through `src/bench.ts`, or `campaign_pulses` through `/v1`? (T031, T032)

<!-- Link targets. Each upstream link uses the pinned commit. -->

[u-commit]: https://github.com/nibzard/durable-researcher/commit/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840
[u-tree]: https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840
[u-tree-api]: https://api.github.com/repos/nibzard/durable-researcher/git/trees/7be65cd5b2d90b9828f20c42e36958c89653aa19?recursive=1
[u-repo-source]: https://api.github.com/repos/steel-experiments/durable-researcher
[u-repo-fork]: https://api.github.com/repos/nibzard/durable-researcher
[u-src]: https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src
[u-tests]: https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests
[u-eval]: https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval
[u-docs]: https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/docs
[u-research-paper]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/research/main-draco.tex
[u-adapters]: https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/adapters
[u-package]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/package.json
[u-server]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/server.ts
[u-config-model]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/config.ts#L27-L58
[u-config-duration]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/config.ts#L65-L93
[u-config-fanout]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/config.ts#L102-L118
[u-vitest]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/vitest.config.ts
[u-readme-harness]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/README.md#L143-L150
[u-readme-test]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/README.md#L322
[u-ledger]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/ledger.ts#L34-L160
[u-ledger-tail]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/ledger.ts#L167-L205
[u-ledger-record]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/ledger.ts#L71-L74
[u-record-claims-tool]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/tools/record-claims.ts#L69-L74
[u-ledger-identity]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/ledger.ts#L207-L223
[u-ledger-status]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/ledger.ts#L264-L272
[u-ledger-confidence]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/ledger.ts#L274-L289
[u-ledger-independence]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/ledger.ts#L312-L319
[u-ledger-coverage]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/ledger.ts#L249-L262
[u-t-ledger-merge]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/ledger-merge.test.ts
[u-types]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/types.ts#L128-L268
[u-types-explanation]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/types.ts#L344-L414
[u-types-result]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/types.ts#L382-L398
[u-explanation]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/explanation.ts#L173-L310
[u-fanout-angles]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/fanout.ts#L37-L95
[u-fanout-run]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/fanout.ts#L117-L170
[u-t-fanout]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/fanout.test.ts
[u-adversarial]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/adversarial-resolution.ts#L70-L112
[u-adversarial-const]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/adversarial-resolution.ts#L15-L21
[u-adversarial-voter]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/adversarial-resolution.ts#L134-L178
[u-t-adversarial]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/adversarial-resolution.test.ts
[u-verify-parse]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/tools/verify-claims.ts#L107-L220
[u-verify-run]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/tools/verify-claims.ts#L368-L587
[u-verify-rewrite]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/tools/verify-claims.ts#L757-L922
[u-verify-const]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/tools/verify-claims.ts#L9-L41
[u-t-verify]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/tools/verify-claims.test.ts
[u-t-verify-contradiction]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/tools/verify-claims-contradiction.test.ts
[u-t-verify-refuter]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/tools/verify-claims-refuter.test.ts
[u-survey-merge]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/survey-merge.ts#L244-L310
[u-survey-prose]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/survey-prose.ts#L80-L105
[u-t-survey-merge]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/survey-merge.test.ts
[u-t-survey-prose]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/survey-prose.test.ts
[u-t-api]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/api.test.ts
[u-t-api-default]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/api.test.ts#L90-L133
[u-t-service]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/research-service.test.ts
[u-t-harness]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/research-harness.test.ts
[u-t-harness-deep]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/research-harness.test.ts#L26-L31
[u-events-table]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-events.ts#L34-L46
[u-events-list]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-events.ts#L63-L76
[u-event-bus]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/event-bus.ts#L88-L112
[u-event-bus-types]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/event-bus.ts#L8-L57
[u-t-event-bus]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/event-bus.test.ts
[u-turns-replay]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/durable-turns.ts#L21-L67
[u-turns-log]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/durable-turns.ts#L110-L277
[u-turns-rebuild]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/durable-turns.ts#L385-L391
[u-t-turns]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/durable-turns.test.ts
[u-prefetch]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/tools/prefetch.ts#L159-L193
[u-scout]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/tools/scout.ts#L62-L185
[u-scout-default]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/tools/scout.ts#L26-L32
[u-browse]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/tools/browse.ts#L80-L170
[u-url-excerpts]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/url-excerpts.ts#L122-L139
[u-t-prefetch]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/tools/prefetch.test.ts
[u-t-scout]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/tools/scout.test.ts
[u-pdf]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/pdf.ts
[u-code-adapter-host]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/code-adapter.ts#L38-L50
[u-code-adapter-limits]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/code-adapter.ts#L123-L127
[u-executors-quarantine]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-executors.ts#L311-L313
[u-t-pdf]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/pdf.test.ts
[u-steel-header]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/steel-client.ts#L1-L2
[u-steel-engines]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/steel-client.ts#L48-L65
[u-steel-block]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/steel-client.ts#L68-L112
[u-steel-authority]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/steel-client.ts#L271-L343
[u-steel-filter]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/steel-client.ts#L392-L413
[u-steel-spam]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/steel-client.ts#L469
[u-steel-lookup]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/steel-client.ts#L536-L551
[u-browse-cache-table]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/browse-cache.ts#L21-L37
[u-browse-cache-cleanup]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/browse-cache.ts#L105-L150
[u-t-steel-client]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/steel-client.test.ts
[u-t-browse-cache]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/browse-cache.test.ts
[u-campaign-loop]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/campaign.ts#L533-L678
[u-campaign-tables]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/campaign.ts#L163-L243
[u-campaign-budget]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/campaign.ts#L129-L161
[u-campaign-cost]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/campaign.ts#L64-L75
[u-campaign-report]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/campaign.ts#L711-L782
[u-campaign-judge]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/campaign-judge.ts#L47-L160
[u-t-campaign]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/tests/campaign.test.ts
[u-harness-types]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-harness.ts#L6-L41
[u-executors-registry]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-executors.ts#L603-L618
[u-executors-task]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-executors.ts#L68-L141
[u-executors-team]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-executors.ts#L288-L339
[u-executors-campaign]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-executors.ts#L341-L395
[u-evidence-bundles]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/docs/proposals/evidence-bundles.md
[u-cost-tracking]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/docs/proposals/cost-tracking.md
[u-structured-output]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/docs/proposals/structured-output.md
[u-architecture]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/docs/ARCHITECTURE.md
[u-improvements]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/docs/improvements.md
[u-routes]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/routes.ts
[u-routes-read]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/routes.ts#L21-L37
[u-routes-create]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/routes.ts#L64-L77
[u-routes-notfound]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/routes.ts#L151
[u-auth]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/auth.ts#L10-L23
[u-schemas-request]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/schemas.ts#L77-L138
[u-schemas-harness]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/schemas.ts#L40-L75
[u-schemas-select]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/schemas.ts#L112
[u-schemas-limit]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/schemas.ts#L140-L156
[u-openapi]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/openapi.ts
[u-openapi-request]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/openapi.ts#L297-L315
[u-harness-select]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-harness.ts#L56-L82
[u-service-table]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-service.ts#L68-L89
[u-service-hash]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-service.ts#L91-L107
[u-service-fetch]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-service.ts#L149-L156
[u-service-status]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-service.ts#L182-L203
[u-service-start]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-service.ts#L300-L331
[u-service-actions]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-service.ts#L345-L368
[u-service-report]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-service.ts#L289-L298
[u-responses-problem]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/responses.ts#L28-L43
[u-responses-405]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/responses.ts#L45-L59
[u-run-status]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/service/research-runs.ts#L7-L14
[u-api-types-run]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/api/types.ts#L56-L71
[u-bench]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/bench.ts
[u-bench-main]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/bench.ts#L55-L119
[u-eval-pyproject]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/pyproject.toml
[u-eval-readme-concurrency]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/README.md#L58
[u-eval-readme-tests]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/README.md#L156
[u-eval-readme-data]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/README.md#L145
[u-eval-cli-default]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/cli.py#L97
[u-eval-cli-limit]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/cli.py#L115-L124
[u-eval-cli-defaults]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/cli.py#L200-L212
[u-eval-runner-skip]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/runner.py#L78-L92
[u-eval-runner-env]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/runner.py#L98-L102
[u-eval-runner-timeout]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/runner.py#L132-L141
[u-agent-cachekey]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/agent.ts#L76-L81
[u-eval-judge-provider]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/judge.py#L546-L554
[u-eval-judge-retry]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/judge.py#L668-L693
[u-eval-judge-path]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/judge.py#L936
[u-eval-judge-parse]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/judge.py#L242-L262
[u-eval-judge-prompts]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/judge.py#L24-L27
[u-eval-judge-prompts-2]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/judge.py#L89-L92
[u-eval-score-rr]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/score.py#L51-L70
[u-eval-score-draco]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/score.py#L73-L114
[u-eval-golden]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/golden.py#L60-L69
[u-eval-compare]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/compare.py#L14
[u-eval-report]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/report.py#L143-L148
[u-eval-data-golden]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/src/bench/data.py#L126-L135
[u-modegolden]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/data/modegolden/tasks.jsonl
[u-eval-data-draco]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/data/draco/test.jsonl
[u-eval-data-rr]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/data/researchrubrics/processed_data.jsonl
[u-eval-readme-runs]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/README.md#L158-L168
[u-eval-prelim]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/reports/preliminary-2026-04-10.md
[u-eval-scoreboard]: https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/runs/SCOREBOARD.md
