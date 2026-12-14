# Durable Researcher — Product & Engineering Specification

**Status:** Proposed V1 implementation specification  
**Scope:** General-purpose, web-grounded deep research  
**Baseline:** [nibzard/durable-researcher](https://github.com/nibzard/durable-researcher)  
**Core stack:** Qwen 3.8 27B · Swappable decision model · Parallel / Exa · Earendil Absurd · GPT / Claude · json-render

## 1. Product definition

Build a fast, massively parallel deep research system that produces a single coherent, evidence-backed report. Instead of making users wait for a long sequential agent loop, the product visibly streams useful findings as dozens of research operations execute concurrently.

The central experience is simple:

1. The user asks a research question.
2. The system immediately begins researching and displays a lightweight visual canvas of emerging findings.
3. Independent workers retrieve, extract, challenge and consolidate evidence in parallel.
4. The selected writer uses the consolidated evidence to write one final report. It uses Qwen by default or a frontier model in state-of-the-art (SOTA) mode.
5. The finished report becomes the primary artifact; the visual canvas is no longer the main view.

**Product promise:** first useful findings in seconds, visibly parallel research, and a high-quality consolidated final report.

**Research thesis.** Smaller models may already be capable enough for deep research. We hypothesize that combining them with specialized decision models, parallel retrieval and evidence verification can match frontier research systems on report quality at a lower cost per verified report. We also test whether this approach reaches the same quality faster.

The canvas is a progress experience, not a second product. It exists to communicate speed and make the wait valuable. It is not an infinite whiteboard, interactive knowledge graph, research notebook or editor.

### 1.1 Product principles

- **Speed first.** Minimize time to the first evidence-backed finding and the verified report. Apply a minimum evidence standard and a spend limit to every run.
- **Parallel breadth, selective depth.** Explore many independent angles concurrently; investigate deeper only where evidence is weak, conflicting or missing.
- **Evidence before prose.** Workers produce structured claims and source passages rather than lengthy independent reports.
- **API first.** The versioned HTTP application programming interface (API) supports the full research workflow. The web interface is its first client.
- **Domain-driven design.** Organize the code around runs, evidence and reports. Each module owns its rules and exposes a small public interface.
- **Specialized intelligence.** The configured decision provider makes semantic judgments. Qwen performs research and writes the final report by default. Users can choose a frontier writer. Application code controls execution.
- **Durable by default.** Refreshing the browser, disconnecting or restarting a worker must not lose committed research.
- **Simple product, sophisticated backend.** Do not expose internal orchestration complexity as required user interaction.
- **Honest uncertainty.** Distinguish observed facts, estimates, interpretations and unresolved questions. Do not equate repeated claims or model confidence with truth.

### 1.2 V1 scope

In scope: open-web research, citations, concurrent research workers, bounded adaptive follow-up, claim verification, persistent runs, visual findings during execution, a streamed Markdown report, stop-and-finalize and cancel, basic history, report download, and evaluation.

Out of scope: infinite canvas, draggable cards, user-authored visualizations, card-level steering, multi-turn follow-up questions on completed reports (seeded follow-up runs remain a post-V1 option), autonomous multi-day campaigns in the new harness, private data connectors, browser automation for authenticated websites, arbitrary model-generated frontend code, collaborative workspaces, scheduled monitoring, and PDF export. The existing campaign harness can remain available separately. A research-dossier API is a possible later product, not a V1 user-facing deliverable.

## 2. User experience

### 2.1 Research flow

The main screen contains a question input, a research mode selector (Fast or Deep), a **Report writer** selector, and a submit action. **Report writer** shows the configured research model as the default and offers **SOTA** when configured. Either writer works with either research mode. After submission, keep the question visible and open the research view immediately. Broad retrieval can start while the research plan is being generated. When a question is ambiguous, stated assumptions can appear early as a compact status or assumption card so the user can cancel and refine immediately.

The research view displays actual elapsed time, in-flight research operations or branches, distinct sources examined, and a small set of useful visual cards. A short status line indicates the current phase: discovering, investigating, checking evidence, or writing the report. These phases may overlap internally.

Cards appear as useful findings become available, not for each raw API response. A first card should be a substantive, sourced finding whenever possible; a loading skeleton is not a finding. Do not fake progress, activity counts, evidence coverage or elapsed time. Avoid a percentage progress bar unless it is based on a defined measurable quantity; phase labels and factual counters are preferable.

Once synthesis starts, keep a small selection of findings visible while the report streams. When the report is complete and verified, transition the primary view to the report; if verification revises the streamed draft, show a subtle "Verified with revisions" indicator and replace content cleanly while preserving scroll position rather than silently snapping text. For `partial` runs, render the qualified report with a prominent coverage or verification caveat banner. For `failed` runs, show a clear failure reason without displaying an unsourced draft; for `cancelled` runs, stop cleanly and preserve any partial history. The user can read, copy or download the report as Markdown. Prior research runs are available in a simple history list; reload restores their current status or completed report.

### 2.2 Visual progress canvas

Use [json-render](https://github.com/vercel-labs/json-render) with a small, allowlisted React/shadcn component catalog. Treat generated UI as validated data, never executable code or arbitrary HTML. [AI Elements](https://elements.ai-sdk.dev/) may be used for sources, messages, loading states and streaming Markdown where useful.

Initial catalog:

| Card | Content |
|---|---|
| Finding | Short headline, one or two sentences, citation references |
| Metric | Value, unit, label, date/scope when applicable, citations |
| Comparison | Two to five comparable entries with labeled values or attributes |
| Chart | Simple bar or line chart from actual structured numeric data |
| Table | Small set of useful, structured rows and columns |
| Uncertainty | A material contradiction, missing evidence or caveat |

Use a responsive grid with restrained entrance animations. Start with an approximately 8–12-card visible limit, configurable in code. The backend's serialized run consolidator (not concurrent branch workers) ranks, deduplicates and caps visible findings by novelty, materiality, diversity and evidentiary support, updating cards conservatively to avoid mid-read eviction flicker. Update a card in place if its source claim changes; do not show a succession of duplicates. Cards can open source links, but no card editing, dragging, pinning or other research controls are required.

Cards should be produced from extracted evidence using deterministic mapping where possible. The research model may supply a typed visual hint in its normal extraction output. The decision provider may classify card relevance if needed, but no dedicated model call is required merely to create UI. The UI must never block the research pipeline. Invalid chart/table data falls back to a plain finding card or is omitted. Clearly mark preliminary/disputed findings; retract or revise cards if contradicted. Only evidence-backed numeric values may be charted.

The final report is the only primary research artifact. Cards and events are persisted as needed for reconnect/replay; they are not independently authored or exported artifacts.

### 2.3 Final report

The final artifact is a versioned Markdown document with:

- A descriptive title and concise executive summary.
- A direct answer to the user's question and appropriately structured analysis.
- Relevant tables, comparisons, dates and quantitative findings when useful.
- Inline citations attached to material factual claims, with a deduplicated source list and stable source references.
- Contradictions, caveats, missing evidence and limitations where material.
- Research date and, if interrupted or budget-limited, an explicit coverage limitation.

Report structure adapts to the question; do not force every report into an identical template. Recommendations are grounded in the evidence and clearly distinguished from facts. The final model should synthesize rather than concatenate worker outputs. Final report download uses the persisted, verified version, not an unverified partial stream.

**Note 2026-12-11 (report caveats and coverage limitations).** Caveats and coverage limitations appear at the end of the report (`## Caveats` and `## Coverage limitation`, and the UI footer below the report) rather than stacked above the executive summary. When the dossier covers every required question (`partial = 0` and `missing = 0`), stopping at a time, budget, or client limit does not add a coverage limitation; an interrupted draft or a degraded fallback still records one.

### 2.4 Research modes and targets

The following are proposed engineering defaults, not measured SLAs or provider quotas. Tune with real workloads and negotiated capacity.

| Parameter | Fast | Deep |
|---|---:|---:|
| Initial research branches | 4–8 | 12–24 |
| Max total branches (including follow-ups) | 16 | 64 |
| Max search API requests | 24 | 100 |
| Max search rounds per branch | 2 | 3 |
| Evidence-collection time budget | 8 s | 20 s |
| Synthesis + verification time budget | 17 s | 40 s |
| Hard wall-clock limit | 60 s | 120 s |
| First useful finding target (p50) | ≤ 3 s | ≤ 3 s |
| Evidence dossier ready target (p50) | ≤ 8 s | ≤ 20 s |
| Report complete target (p50) | ≤ 25 s | ≤ 60 s |
| Report complete target (p95) | ≤ 45 s | ≤ 100 s |
| Desired report output | 1–2.5K tokens | 2.5–6K tokens |
| Provisional max run spend | $0.35 | $1.50 |

The report latency targets apply to Qwen. Measure and publish report latency separately for SOTA. Both modes use the same run limits. Targets assume sufficient provider capacity and evidence. To hit the ≤ 3 s first-useful-finding target, the coordinator executes the initial speculative search directly on startup (avoiding extra child-queue hop latency) and may emit a clearly labeled preliminary card after extraction and excerpt validation while entailment checking upgrades or retracts it in place. Deep mode's 12–24 initial / 64 max branches and 3 rounds assume sufficient per-run concurrency headroom; under shared multi-run pool load, the scheduler trims breadth and follow-up rounds to respect the 20 s evidence cutoff. Within the synthesis + verification budget, reserve an explicit verification window before admitting more research work or starting long-form drafting. Budget expiry is not evidence completeness; return a qualified partial report where justified. Unusually complex queries may need more time or a different research strategy. If the selected writer or verifier cannot finish within the remaining hard wall-clock limit, finalize a clearly labeled partial result or fail explicitly rather than silently presenting an unfinished draft as complete.

`RESEARCH_<MODE>_SYNTHESIS_VERIFICATION_MS` sets the “Synthesis + verification time budget” of a deployment. README.md, “Tuning variables of a mode”, has that variable and the other values that a deployment sets for the work of a run of a mode. Two of them, `RESEARCH_<MODE>_WRITER_CONTEXT_TOKENS` and `RESEARCH_<MODE>_WRITER_MAX_COMPLETION_TOKENS`, set the reservation of the call of the report writer. The finalization reserve of §7.3 is at least that reservation and the charge of the checks of the report.

**Note 2026-12-11 (Fast evidence-collection deadline).** Fast mode raises the default evidence-collection time budget from 8 s to 15 s (`RESEARCH_FAST_EVIDENCE_DEADLINE_MS=15000`) so branches that read full HTML pages and PDFs can finish claim extraction and analysis without timing out at 8 s.

## 3. System architecture

```mermaid
flowchart TD
  U[Web or other client] --> API[ResearchRun HTTP API]
  API --> A[Research application use cases]
  A --> O[Absurd durable run coordinator]
  O --> J[Decision provider: classify and route]
  O --> P[Research model: plan and hypotheses]
  O --> S0[Speculative initial search]
  J --> O
  P --> Q[Bounded concurrent research tasks]
  S0 --> E[Evidence processing]
  Q --> S[Parallel / Exa search and extraction]
  S --> E
  E --> F[Decision provider: relevance and grounding / research model extraction]
  F --> L[(PostgreSQL evidence ledger)]
  L --> G[Coverage, contradictions and gaps]
  G -->|valuable follow-up| O
  L --> V[Durable event log]
  V -->|Run events| API
  API -->|Server-Sent Events| U
  L --> D[Frozen research dossier]
  D --> W[Selected writer: research model or SOTA]
  W --> X[Claim and citation verification]
  X --> R[Persisted final Markdown report]
  W -. draft stream .-> V
  R --> V
```

The system has four conceptual roles:

| Role | Technology | Responsibility |
|---|---|---|
| Control decisions | TypeSafe Jev or a self-hosted decision model | Classification, relevance, support/refutation, gap scoring |
| Research compute | Cerebras `qwen-3.8-27b` or self-hosted generation | Planning, query generation, extraction, analysis, targeted follow-up |
| Retrieval | Parallel, Exa, a direct read of public pages (Defuddle), optional Steel | Search, excerpts, and the pages in full that the decision provider selects |
| Synthesis | The configured research model or SOTA writer | Global analysis and final report writing |

Absurd provides durable workflow execution; PostgreSQL holds application state. An ordinary TypeScript scheduler applies all budgets, thresholds, permissions and cancellation. The coordinator normally calls the selected writer once per run. No agent-to-agent chat, separate message broker, graph database or Redis is required for V1.

### 3.1 Technology choices

- **Backend:** TypeScript on Bun. Extend the existing `Bun.serve` entry point and `createApiHandler` adapter. The baseline already accepts standard `Request` objects, returns `Response` objects and serves OpenAPI. [Server entry point](https://github.com/nibzard/durable-researcher/blob/master/src/api/server.ts) · [API routes](https://github.com/nibzard/durable-researcher/blob/master/src/api/routes.ts)
- **Durability:** Earendil Absurd with long-lived shared worker pools; PostgreSQL for application data and event log.
- **Model integrations:** native provider clients or Vercel AI SDK adapters behind a small internal interface. The Cerebras provider must preserve model-specific reasoning controls; verify SDK support before choosing the adapter.
- **Frontend:** Next.js, React, shadcn/ui and json-render, with optional AI Elements. Use HTTP for commands and reads, and Server-Sent Events (SSE) for live updates. Bind the web client to the published API contract so another client can take its place.
- **Validation:** Zod or equivalent runtime schemas plus TypeScript discriminated unions.
- **Observability:** structured logs, trace IDs, OpenTelemetry-compatible metrics/traces.
- **Deployment:** web frontend, API/event gateway and shared durable workers, backed by PostgreSQL. Initially deploy as a few processes/containers; no Kubernetes or Kafka requirement.

### 3.2 Domain modules and dependencies

Use a modular monolith for the backend code. The HTTP server and worker can run in separate processes and use the same application modules. Keep one PostgreSQL database so operations that span modules can share a transaction.

| Module | Owns | Public operations |
|---|---|---|
| Research runs | Run identity, lifecycle, writer choice, budgets, task admission and coverage goals | Create, read, list, cancel and finalize runs. Coordinate research work. |
| Evidence | Source snapshots, passages, claims, claim links and frozen dossiers | Record evidence, assess coverage and freeze a dossier. |
| Reports | Drafts, citation verification and final report artifacts | Write from a frozen dossier, verify claims and read the persisted report. |

Each module owns changes to its data and exposes commands or queries through its public TypeScript interface. Use the same domain terms in code, tests and API documentation. Pass run IDs and explicit data across modules, such as a frozen dossier and a verification result. The application coordinator controls calls between modules. It can commit state changes and replayable events in one transaction through the persistence adapter.

Keep dependencies pointed inward. HTTP handlers and Absurd jobs call application use cases. Use cases enforce rules with the domain model and call interfaces for storage, scheduling and provider access. PostgreSQL, Absurd and provider adapters implement those interfaces. Wire concrete adapters at the server and worker entry points. Domain code uses plain TypeScript types and keeps framework, database and provider types outside its public interfaces.

The HTTP adapter validates requests, maps the authenticated principal to an application identity and converts results to public responses. The application layer enforces ownership and run rules. The web client imports only client code and public contract types. Render findings and reports in the client.

## 4. Research execution

### 4.1 Run coordinator

The coordinator is a durable task per research run. It owns the research deadline, mode, provider configuration, task reservations, coverage requirements and finalization decision. Its state is typed application state, not an ever-growing LLM conversation. All independent work is scheduled concurrently subject to available capacity.

Run lifecycle:

```text
queued -> researching -> synthesizing -> verifying -> completed
                    |               |             -> partial / failed
                    +-> cancelled
```

A stop-and-finalize request stops admitting new research and proceeds using committed evidence. A cancel request stops the entire run, including synthesis. Cancellation is cooperative; already accepted upstream calls may finish or incur charges. A terminal state is immutable; retrying a failed or completed run creates a new run, optionally seeded from prior evidence in a later iteration.

### 4.2 Intake and planning

At admission, validate request size, modes, identity and budget. Resolve the requested report writer and reserve its synthesis cost before accepting the run. Create the run transactionally and enqueue durable execution. The decision provider classifies intent (lookup, extraction, comparison/survey, synthesis) and complexity. Simple questions use fewer branches rather than paying a fixed deep-research overhead.

In parallel, issue one broad speculative search from the original question and ask the research model for a compact typed research plan. The plan includes required questions/claims, distinct research angles, candidate hypotheses, source preferences and initial queries. Validate and deduplicate the plan. Prefer primary sources for material claims; deliberately include counter-evidence and alternative hypotheses where appropriate.

The plan reads the question and, when the first search is fast enough, its results. The task of the plan waits at most `RESEARCH_<MODE>_PLAN_EVIDENCE_WAIT_MS` for the results of the speculative search and reads the title, the link and the start of the text of at most 10 of them. Thus the plan can use the usual spelling or the usual name of the subject of a question that states it differently. The plan is then model output that retrieved text can change (§11): each query of the plan passes the first rule of a follow-up query. A value of 0 makes the plan read the question only. README.md, “Tuning variables of a mode”, has the variable.

Planning is bounded. If it fails or exceeds its stage budget, fall back to a conservative deterministic plan using the original question and already retrieved evidence. Do not block retrieval on perfect planning or require a clarification round by default; state reasonable assumptions when necessary.

### 4.3 Parallel workers

A worker owns a small research objective and a limited task budget. It is mostly stateless between durable steps. It can generate queries, search, extract candidate claims and passages, and identify gaps. It does not write a mini-report, hold the entire global conversation, or directly mutate canonical merged claims. Workers follow an **append-and-consolidate** model: branch workers append immutable `source_snapshots`, `evidence_passages`, and raw candidate claims, while a single serialized per-run consolidator (driven by the coordinator) deduplicates claims, links contradictions, updates coverage, and projects ranked `FindingCard`s and public run events. This prevents TOCTOU deduplication races, $O(N^2)$ concurrent comparisons, card flicker, and cross-branch database lock contention.

Use two forms of fan-out:

- **Horizontal:** different dimensions of a question, e.g. market, technology, policy, competitors and risks.
- **Redundant/adversarial:** independent investigations of competing answers or a small number of high-impact claims. Use this selectively, not for every finding.

Process search results as they arrive. A slow or failed branch does not block unrelated work. Prefer a bounded async pool within a durable task for cheap calls, and durable tasks for meaningful retry/recovery boundaries. The coordinator must be able to consume completed evidence without waiting on all branch promises.

### 4.4 Retrieval policy

Use Parallel as the default broad search provider and Exa as complementary retrieval for semantic discovery, difficult or niche queries, or independent source discovery. Prefer fast search modes for most calls and deeper modes only for material unresolved gaps. Provider choice and mode names are configurable; verify current API contracts, pricing and quota headers during implementation.

V1 relies on provider-managed search and extraction (Parallel/Exa) by default and avoids direct backend URL fetching in the core path. Direct URL fetch, page-aware PDF parsing, and Steel browser fallback from the old repository remain gated, isolated optional adapters enabled only when a permitted public page requires them and budget permits. Respect robots, access controls and source terms; do not attempt to bypass paywalls or authentication. Clearly distinguish search-result snippets from inspected source passages.

**Note 2026-12-10 (the read of a page in full).** The live mode reads public pages in full with a direct request. Thus the sentence above is true for the fixture mode only: a direct read is in the core path of the live mode. The adapter `direct` is in `src/providers/direct`. After each search, the decision provider judges the results. The branch reads the pages of the results that it judged relevant with certainty. It reads no page of a result that repeats another result. A branch keeps at most three pages for one search and eight pages in all. The rank of a branch puts a primary source first, and the primary sources of many subjects are files of PDF or pages that refuse a client that is not a browser. Thus a read that gives no page gives the place of its result to the next result of the search: a search starts at most six reads, and a branch at most sixteen. The reads start when the judgments of a search arrive, and they overlap the other searches of the branch. The branch waits at most 1.5 seconds after its last search for its pages, and not in the last 2 seconds of the research of the run, because its batch and its extraction need that time. When the wait ends, a page that is not in stays an excerpt, and the reads that continue end. One read ends at 2.5 seconds.

One read makes one request to the page and at most three requests to the pages where the page leads. The client gives its name, `Mozilla/5.0 (compatible; deep-sprinter/0.1)`. It sends no credential and no cookie, and it solves no challenge. It reads HTML of at most 2 MB. [Defuddle](https://github.com/kepano/defuddle) converts the page to Markdown of at most 40,000 code points. A pool of four threads of the runtime parses the pages. A page that parses slowly does not hold the worker.

Before a request, the link must be a public page of the web, and each address of its host must be public. Before its first request to a host, the adapter reads the file of robots of the host. It follows the rules of [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309) for the groups of `*`, and it keeps them for one hour. It also follows the least time between two requests that a host states (`Crawl-delay`). A host whose file of robots the adapter cannot read permits no page. These pages stay excerpts: a page that its host does not permit, a page that refuses the client, a page behind a challenge or a payment, a page that is not HTML, a page with a different title than the title that the search named, and each PDF.

A page gives at most three passages of 1,000 code points each: its start and the parts that state the most terms of the research. The extraction reads them with the excerpts. The ledger states a page in full with the provider `direct` and the capture type `full_content`. An excerpt stays a capture of the type `search_excerpt`. In the batch of the task, the page in full takes the place of its excerpt, and the two captures share one citation id. Two results can lead to one page, for example by a redirect. The first result that gives the page keeps it, and the other result keeps its excerpt. A claim must quote a passage of its source, as before. The result of a task states the number of its pages in full in `reading.pages`.

**Note 2026-12-11 (documents of PDF).** The adapter of the direct read also reads documents of PDF (`application/pdf`) of at most 10 MB in the same pool of four threads, with [unpdf](https://github.com/unjs/unpdf) and no optical character recognition. The branch gives the reader the title that the search gave and the texts of the research of the branch. The capture keeps the title of the search and sets no publication date from the metadata of the file. A file without at least 500 code points of text is a scan and gives no page. The reader removes lines of a table of contents with dot or ellipsis leaders, page numbers of one to three digits in a document of many pages, and lines of two words or more that repeat on at least half of the pages (and on three pages at the least), joins lines into paragraphs, and keeps each page with at least 200 code points of text. When a document is longer than 40,000 code points, the capture keeps the first page with text and the pages that state the most terms of the research, in the order of the document, within 40,000 code points. In a document of many pages, each kept page starts with a heading `## Page N`, so the passages keep page numbers. All other limits of the direct read stay the same: three passages of 1,000 code points for one page, 2.5 seconds for one read, at most three pages and six reads for one search, and at most eight pages and sixteen reads for one branch. A file above 10 MB, a scan, a file that needs a password, or a host that refuses the client stays an excerpt.

Deduplicate normalized queries before dispatch and canonicalized URLs/content hashes after retrieval. Do not merge distinct versions, date ranges or document editions solely because URLs resemble one another. Prefer official documents, original research and direct data over low-quality repetition. Preserve the retrieval timestamp, publication date when known, content hash and exact supporting passages. A source may be reused across multiple branches.

If a provider times out or is throttled, use bounded retry with jitter or switch provider when time and budget permit. Do not make every query against both providers; selectively hedge tail latency and critical gaps.

#### Document capture and local computation

Use the search excerpt first. When optional full-document extraction is enabled and an excerpt is insufficient for an important public document, the retrieval adapter can fetch it within the remaining run budget. For PDFs, use a dedicated parser in the document extraction adapter. Preserve page numbers with extracted passages and table rows. Store bounded normalized content and source metadata in the evidence ledger. A scanned, oversized or unreadable file returns a typed extraction status. Seek another source or record a gap when extraction fails. Keep optical character recognition out of the default path.

Give the configured research model one optional computation tool, `execute`, invoked inside bounded branch analysis or consolidation rather than an unbounded multi-turn loop, with at most one bounded repair step per call. It runs a short, stateless Python snippet in Monty on text, table rows or numbers already available to the run. Use it on demand to parse extracted text, clean rows, join data from several sources, or verify arithmetic. For example, sum values from a cited table and retain the input row references. PDFs go through document extraction before their text or tables reach `execute`. [Monty TypeScript bindings](https://pydantic.dev/docs/monty/quickstart/javascript/)

The coordinator owns tool dispatch and budgets. Give the snippet plain data inputs and return a bounded structured result or a typed error. Use a fresh sandbox session per call from a shared pool. Enforce time, memory, input and output size, concurrency and per-run call limits. Account for the model calls needed to write or repair the snippet. `execute` is an internal model tool. Existing run and report operations remain the public HTTP interface.

### 4.5 Evidence extraction and verification

A typical path is:

1. Normalize and deduplicate search results.
2. The decision provider scores relevance and may classify source type; retain ambiguous or potentially contradictory sources for deeper review.
3. The research model extracts compact, atomic candidate claims linked to exact passages, dates, units and qualifiers.
4. Validate that quoted excerpts occur in the captured content (allow documented whitespace normalization); reject invented spans or references.
5. The decision provider evaluates whether the passage supports, contradicts or is insufficient for the claim; ambiguous or high-impact cases escalate to the research model, additional retrieval or both.
6. Branch workers append the immutable snapshots, passages and candidate claims; the serialized per-run consolidator merges canonical claims, assigns contradiction groups, updates coverage, commits the public events in one transaction, and projects ranked `FindingCard`s.

Grounding is distinct from answer correctness. A passage may support a claim that answers the wrong question, reflects stale data, or misses a material qualifier. Use separate relevance/answer-correctness evaluation and adversarial follow-up for pivotal conclusions. Source independence matters: syndicated copies and derivative reporting are not independent corroboration. A model's probability is a judgment signal, not a calibrated probability of factual truth unless evaluated as such.

### 4.6 Adaptive follow-up and termination

Maintain a bounded list of unresolved requirements, contradictions and promising leads. Reassess coverage whenever a meaningful batch of evidence arrives, or on a short debounced interval. Do not invoke a global LLM after every result. Start with a simple ranking heuristic:

```text
priority = importance * uncertainty * expected_novelty
           / (expected_latency + cost_weight * expected_cost + epsilon)
```

The decision provider supplies semantic ratings where useful; deterministic code normalizes them and owns task admission. Estimate latency and cost from measured provider telemetry. Cap follow-up fan-out, total tasks, query count, attempts, branch depth and spend. Deduplicate equivalent tasks. Reserve resources for verification and final synthesis.

Start with the speculative search and the highest-priority research tasks. Open more slots as evidence exposes gaps. Dispatch the next task only if it can plausibly close a material gap before the research cutoff and fits the available spend, provider quota and concurrency. Use measured provider queue and service times when checking the cutoff. Skip redundant or queued work when it can no longer contribute. A latency preference prioritizes earlier useful evidence within these limits.

Freeze the dossier as soon as material questions have evidence adequate for the requested answer. Track the required questions, supporting evidence and unresolved contradictions. Both Fast and Deep require support for material claims and valid citations. If a limit forces an early finish with a material gap, record the gap and return a partial report when the available evidence supports one.

Stop admitting work when coverage is adequate, additional evidence is unlikely to change the answer, a research deadline/budget is reached, or the user requests finalization. Missing high-impact evidence must become a report caveat, not disappear from the dossier. Stop conditions use explicit required-question coverage plus a bounded heuristic, not a model's unqualified claim that research is finished.

At freeze, stop accepting new contributions to the selected dossier version. Late results may be recorded for diagnostics but cannot silently change the report's evidence. Cancel outstanding research operations where possible and construct a stable snapshot for synthesis.

## 5. Model and decision strategy

### 5.1 Research generation

Use Cerebras `qwen-3.8-27b` as the hosted default. Support a self-hosted generation adapter for planning, extraction, reasoning and report writing. Validate structured output and streaming for the selected runtime and model. The user-provided Cerebras SDK example is the reference for model identifier and request settings. Do not use `reasoning_effort="high"`, temperature 1 and a 32K completion budget for every operation. Use small role-specific budgets and validate supported reasoning modes and structured-output options against the deployed provider/model.

Initial per-call limits (including reasoning tokens where counted by the provider):

| Task | Reasoning effort | Max completion tokens |
|---|---|---:|
| Query expansion | none | 512 |
| Research planning | low | 2,048 |
| Evidence extraction | none / low | 1,536 |
| Branch analysis | low | 2,048 |
| Gap analysis | low / medium | 2,048 |
| Contradiction resolution | medium | 4,096 |
| Exceptional hard reasoning | high | 8,192 |

These are defaults to benchmark, not guaranteed provider settings or universally optimal prompts. Use constrained JSON/schema output where supported, otherwise parse and validate and allow at most one bounded repair. Treat truncation as an incomplete response. Keep prompts compact and reuse stable prefixes where supported. Do not request or expose private chain-of-thought; persist evidence, decisions, brief justifications and usage.

**Note 2026-11-27 (T004).** Send `reasoning_effort` on each call, with the effort of the limits table above. The provider does not reject a call without the field. The model then uses the effort `high` by default. Without the field, 9 of 12 extraction answers stopped at the limit of 1,536 tokens. The report is `eval/reports/pre-m1-provider-throughput.md`.

### 5.2 Decision models

Use the internal `DecisionProvider` for choice, binary judgment and score requests. TypeSafe Jev is the hosted default. [Perplexity pplx-decider](https://huggingface.co/perplexity-ai/pplx-decider-v1.2) and [Cloudflare Clef-Flash](https://huggingface.co/Cloudflare/clef-flash) are candidates for self-hosting. Each adapter maps the serving protocol to the same typed results. Validate labels and scores at that boundary. Allow an uncertain result when evidence is weak or a usable score is unavailable.

| Decision | Expected output |
|---|---|
| Intent / complexity / retrieval route | Enum or choice distribution |
| Source relevance / primary-source likelihood | Binary probability or score |
| Claim-to-passage relation | Support / contradict / insufficient distribution |
| Duplicate or redundant finding | Binary judgment (after cheap exact/lexical screening) |
| Gap importance / expected novelty | Score |
| Answer relevance and correctness screening | Judgment plus escalation decision in code |
| Final citation entailment screening | Judgment |

Calibrate thresholds per model version and decision type. Use research-specific labels and measure relevance recall, unsupported claims accepted, escalation rate and latency. A score from one adapter does not set the threshold for another. Critical numerical claims, disagreements and ambiguous outcomes may need a second check. Batch calls where the selected provider supports it.

**Note 2026-12-10 (the calibration of a decision model).** This build makes two hosted decision adapters: `jev` and `perplexity`. The adapter `perplexity` requests `pplx-decider-v1.2` through the Perplexity Decisions API, with no search of the web. Its cutoffs come from `eval/calibration/perplexity`. That set holds 1,439 labeled decisions of the stored runs, and its files are not in this public repository. Two sessions of a coding agent labeled each item, and no human read the labels. The rule selects the smallest cutoff that meets four conditions: at least 20 certain answers; at least 10 confirmed items of each answer, for a type of two answers; an upper limit of 10 percent on the share of the wrong answers (Wilson, 95 percent); and no costly error near the cutoff. A replay of the set sends each item in the request that the adapter sends. An item that a rule in code decides before the provider gives no row to the rule. The calibration of 2026-12-10 gives a cutoff for nine of the ten types of decision. `answer_relevance` has no cutoff, so the research model checks each pivotal claim. The provider admits 10 requests a second for one organization, and the stage of the research of a run in the Fast mode sends about 30 requests at one time. The limiter holds the last ones for 2.8 seconds, and a branch can lose its claims at its deadline. So a run in the Fast mode keeps `jev`. One request of the screening of the citations holds at most 50 statements and 24,000 estimated tokens.

If the decision provider fails, use deterministic filters and the configured research model for bounded fallback on essential judgments. Skip nonessential judgments. Record fallback usage and cost. Never let a model grant new capabilities, override a budget, or directly mutate run state outside validated operations.

### 5.3 Final report writer

- **Research model** (default, API value `default`) uses the same research provider and model selected for the run (Qwen 3.8 27B by default; the UI displays the configured model label). Set report-specific reasoning and output budgets.
- **SOTA** (`sota`) uses the deployment's configured frontier GPT or Claude model. Benchmark candidates for grounded synthesis quality, latency, cost and context handling.

Resolve the provider and model at run creation. Persist the selection so retries and worker restarts can use it. Offer SOTA only when the deployment configures a frontier writer. Reject a request for an unavailable mode with a clear error.

Distinguish the **FrozenEvidenceSnapshot** (the complete, immutable audit record captured at freeze) from the **WriterContext** (the compact, prioritized subset sent to the writer, targeting 15–50K input tokens depending on mode and question). `WriterContext` includes the original question, plan/coverage, best supported findings, conflicting evidence, quantitative data, deterministic structured tables, derived `execute` calculation artifacts and source passages, with a stable citation index (`S1`, `S2`, …) that resolves deterministically against the frozen snapshot. Preserve decisive evidence and uncertainty; avoid stuffing all raw pages into the prompt. Prioritize evidence by relevance, independence, authority and coverage, not just by worker confidence.

The writer streams one coherent Markdown report. Both modes use the same verification pass (`research.verify`) to check material claims and references:

1. Extract material claims and their cited `[Sx]` sets from the streamed draft.
2. Verify single-citation factual claims with `DecisionProvider` entailment against their cited passages; verify multi-citation synthesized claims and calculated values against the full cited passage set plus calculation lineage, escalating complex syntheses to the research model rather than relying solely on single-passage NLI.
3. Where important claims remain unsupported or contradicted, apply a **controlled patch** (targeted sentence or clause hedging/removal followed by a consistency check against the Executive Summary and summary tables), or permit a single targeted repair if budget/time allow. If core conclusions are affected or unsupported material remains, downgrade the run to `partial` with an explicit verification caveat banner; never silently publish known unsupported material as `completed` and verified. Preserve deterministic tables and calculations where possible rather than asking the writer to reconstruct them from prose.

Report generation can dominate completion latency. Long output and model reasoning add time. Measure both writer modes. Optimize separately for first findings, dossier readiness, first report token and complete verified report. Stream the draft promptly, but distinguish it from the final verified artifact.

### 5.4 Local inference profile

Configure decisions and generation independently, so a deployment can use a local decision model with hosted research or run all inference locally. The local profile uses self-hosted models for decisions, research, report writing and verification. Route all fallback inference to the configured local generation model. Offer SOTA in this profile only when a local writer is configured for it. Validate the selected adapters at startup. Seal the effective provider, model version and calibration settings in the run configuration so retries use the same settings.

Use operator-configured inference endpoints. For example, a self-hosted vLLM service can expose generation through its OpenAI-compatible API and Clef through its structured decision endpoint. Keep serving details inside the adapters. Apply concurrency limits per runtime. Count both models against shared accelerator capacity when they run on the same device. Track queue time, token usage and estimated compute cost alongside any billed charges. [vLLM generation](https://docs.vllm.ai/en/latest/serving/online_serving/) · [vLLM structured decision models](https://github.com/vllm-project/vllm/blob/main/docs/models/structured_decisions_models.md)

Configure retrieval independently. Live web runs still contact public sources or a search provider. Use the existing search interface with a local corpus or fixtures for a fully offline run. Use a local judge or stored verdicts when running the evaluator offline.

## 6. Data and evidence contracts

Reuse the existing `ResearchLedger`, `ResearchClaim`, `Evidence`, `EvidenceExcerpt`, `ClaimEvidenceLink`, `RequiredClaim`, and `ExplanationModel` concepts. Introduce stable run-wide IDs and persisted evidence mutations rather than making worker-local arrays the canonical shared state.

The following TypeScript sketches specify application-level contracts, not third-party SDK signatures. Exact implementation may reuse or evolve existing types rather than duplicate them.

```ts
type Id = string;
type ISODateTime = string;
type ResearchMode = 'fast' | 'deep';
type ReportWriterMode = 'default' | 'sota';
type ClaimStatus = 'open' | 'supported' | 'contested' | 'refuted';
type Relation = 'supports' | 'contradicts' | 'insufficient';

interface ResearchPlan {
  question: string;
  requiredQuestions: { id: Id; text: string; importance: number }[];
  branches: {
    id: Id;
    objective: string;
    requiredQuestionIds: Id[];
    queries: string[];
    hypothesis?: string;
  }[];
}

interface SourceSnapshot {
  id: Id;
  runId: Id;
  url: string;
  canonicalUrl: string;
  title: string;
  retrievedAt: ISODateTime;
  publishedAt?: ISODateTime;
  provider: 'parallel' | 'exa' | 'steel' | 'direct' | 'fixture' | 'local_corpus';
  captureType: 'search_excerpt' | 'full_content';
  contentHash: string;
  contentRef: string;
  independenceGroup?: string;
}

interface EvidencePassage {
  id: Id;
  sourceId: Id;
  text: string;
  pageNumber?: number;
  // `startOffset` and `endOffset` count Unicode code points, the unit of each length in the contract.
  startOffset?: number;
  endOffset?: number;
}

interface ResearchClaim {
  id: Id;
  runId: Id;
  version: number;
  text: string;
  kind: 'fact' | 'estimate' | 'inference' | 'hypothesis';
  status: ClaimStatus;
  requiredQuestionIds: Id[];
  branchIds: Id[];
  evidenceIds: Id[];
  contradictionGroupIds: Id[];
  qualifiers?: string[];
  asOf?: string;
}

interface ClaimEvidenceLink {
  claimId: Id;
  passageId: Id;
  relation: Relation;
  judgment?: {
    providerId: string;
    modelId?: string;
    calibrationVersion?: string;
    score?: number;
    reason?: string;
  };
}

// Claims that the same passages make incompatible. A passage that supports one claim and contradicts another puts both claims in one group.
// The claims of a group stay apart: the ledger does not average them.
interface ContradictionGroup {
  id: Id;
  claimIds: Id[];
  passageIds: Id[];
  members: {
    claimId: Id;
    supportingPassageIds: Id[];
    contradictingPassageIds: Id[];
  }[];
}

// One source of the citation index of a frozen dossier.
interface Citation {
  citationId: string;
  sourceId: Id;
  title: string;
  url: string;
  // The link that identifies the page of the source. A dossier that an older build froze has no such member.
  canonicalUrl?: string;
}

interface DerivedCalculation {
  id: Id;
  snippet: string;
  inputRefs: Id[];
  units?: string;
  runtimeVersion: string;
  output: string;
}

interface StructuredTable {
  id: Id;
  title: string;
  columns: string[];
  rows: string[][];
  cellProvenance?: ({ claimId?: Id; sourceIds?: Id[] } | null)[][];
}

interface ResearchDossier {
  runId: Id;
  version: number;
  frozenAt: ISODateTime;
  question: string;
  plan: ResearchPlan;
  claims: ResearchClaim[];
  passages: EvidencePassage[];
  links: ClaimEvidenceLink[];
  contradictionGroups: ContradictionGroup[];
  sources: SourceSnapshot[];
  // `citations[i]` names `sources[i]`, in the order in which the run appended the sources. Each capture of one page
  // has the identifier of that page: `S` and the position of the first capture of the page, plus one.
  citations: Citation[];
  structuredTables?: StructuredTable[];
  derivedCalculations?: DerivedCalculation[];
  unresolved: { questionId?: Id; claimIds?: Id[]; description: string; importance: number }[];
  coverage: { requiredQuestionId: Id; state: 'covered' | 'partial' | 'missing' }[];
  stopReason: 'sufficient' | 'deadline' | 'budget' | 'user_finalize' | 'degraded';
}
```

`ResearchDossier` represents the complete `FrozenEvidenceSnapshot` at freeze; synthesis builds a ranked, token-bounded `WriterContext` projection from it while keeping citation IDs (`S1`, `S2`, …) bound to the frozen snapshot. Claim identity must not be based only on approximate semantic similarity. Dates, geography, entities, denominators, units and negation can change the meaning of superficially similar statements. Merge exact duplicates safely, use cheap similarity to find candidates, and apply semantic checks only to plausible merge candidates. Retain all original evidence links and source provenance. Separate mutually incompatible claims and associate them with a contradiction group instead of averaging them.

Maintain append-only source snapshots and passage references. The UI and report must resolve references against immutable captured evidence rather than trusting model-authored URLs. Use a deterministic citation mapping such as `S1`, `S2`, … assigned to sources in the frozen dossier; the writer can emit `[S1]` and the renderer can map it to a human-readable hyperlink and bibliography. Validate each citation ID and its associated claim. A source may be present in the dossier without being cited in the final report.

**Note 2026-11-28 (T011).** The sketches above now list the contradiction groups and the citation index of the evidence domain. `ResearchClaim` has `contradictionGroupIds`. `ResearchDossier` has `contradictionGroups` and `citations`. The offsets of `EvidencePassage` count Unicode code points. The types of the evidence domain are in `src/research/evidence/types.ts`.

**Note 2026-12-08.** A source of the ledger is one capture of a page. A search can capture one page two times with two excerpts, so the ledger keeps two sources for that page. Before this date, each capture had its own identifier. Then a report listed one page two times, and the checks of a statement that cited one capture did not read the passage of the other capture. Now the citation index gives one identifier to each page: `citations[i]` names `sources[i]` and has the identifier of the page of that source, which is `S` and the position of the first capture of the page, plus one. `Citation` has `canonicalUrl`. A report, the context of the writer and the checks of the claims read one page as one source, and a statement that cites a page reads the passages of each capture of that page. The canonical link of a source is its captured link without an empty fragment and without a parameter that tracks a click or a reader (`utm_*`, `fbclid`, `email_hash` and such). The source list of a report states the canonical link of a page. A dossier that froze before this date keeps the index that it has, because a report of that time cites that index. The count `sourcesExamined` of a run counts the pages and not the captures.

### 6.1 Finding payload contract

```ts
interface ValueProvenance {
  claimId?: Id;
  sourceIds?: Id[];
}

type Visual =
  | { kind: 'finding' }
  | { kind: 'metric'; value: number; unit: string; label: string; asOf?: string }
  | { kind: 'comparison'; entries: { label: string; value: string; claimId?: Id; sourceIds?: Id[] }[] }
  | { kind: 'chart'; chart: 'bar' | 'line'; unit: string;
      points: ({ label: string; value: number } & ValueProvenance)[] }
  | { kind: 'table'; columns: string[]; rows: string[][];
      cellProvenance?: (ValueProvenance | null)[][] }
  | { kind: 'uncertainty' };

interface FindingCard {
  id: Id;
  version: number;
  rank: number;
  title: string;
  summary: string;
  claimIds: Id[];
  sourceIds: Id[];
  sources: { id: Id; title: string; url: string }[];
  status: ClaimStatus;
  visual: Visual;
}
```

The API publishes validated findings as renderer-independent data, including server-assigned `rank` for deterministic 8–12 card ordering/capping and inline `sources` summaries so SSE clients can immediately render clickable citations without refetching the full run snapshot. The web client maps `FindingCard` into its allowlisted json-render catalog. Validate source links, numeric ranges, chart semantics, row widths and length limits. Keep per-value provenance in the evidence model (and on `points`, `entries` and `cellProvenance` when drawn from multiple claims) for charts and tables. Chart only evidence-backed values. Reject unknown components, executable expressions, unapproved actions and arbitrary HTML. Escape source-provided text.

## 7. Durability, scheduling and operational limits

### 7.1 Absurd execution boundaries

Use Absurd for parent runs and bounded durable units of work. Suggested shared task types: `research.run`, `research.plan`, `research.branch`, `research.synthesize`, `research.verify`. Search and decision requests can run in local async pools inside a branch; avoid creating an Absurd task or checkpoint for every tiny classification unless failure recovery requires it.

Persist results at meaningful boundaries: plan accepted, source/evidence batch committed, follow-up task admitted, dossier frozen, report draft stored, report verified. A restarted coordinator reconstructs its run from committed application state and task outcomes. Use stable task keys derived from run ID, objective and attempt/generation. Reconcile orphaned tasks and interrupted state transitions on startup. To prevent lost wakeups and unbounded replay history in Absurd, persist a database reconciliation cursor and coalesce worker-completion signals so no completion is missed between checking PostgreSQL and sleeping, and bound coordinator replay history via periodic continuation/state checkpoints rather than unbounded loop replay.

**Note 2026-11-27 (T005).** A coalesced worker-completion signal needs one Absurd event name for each wake generation. An Absurd event name holds one payload. A second emit of the same event name changes nothing. The evidence for the notes of T005 in this section is in `spikes/absurd-coordinator/README.md` and in `learnings.md`.

**Note 2026-11-27 (T005).** This note corrects the phrase `continuation/state checkpoints` in this section. A state checkpoint does not bound the replay history. Each claim of a task loads all checkpoint rows of that task. Only a continuation into a new task bounds the history. After 24 waits, the last wake loaded 74 rows with a checkpoint for each round and each wait. It loaded 4 rows with a new task after each 4 waits.

Use a small number of long-lived queue/worker pools shared by research runs, not a new queue and worker per branch. Initial deployment targets, subject to quota-aware admission:

| Workload | Illustrative global in-flight cap |
|---|---:|
| Active research runs | 8 |
| Research model calls, including synthesis on the same provider | 32 |
| Search / extract calls | 64 |
| Decision model calls | 64 |
| Report syntheses across both writers | 4 |

These are deployment-wide example settings, not expected throughput or hardcoded per-run defaults. Keep global and per-run budgets separate. Size global concurrency caps to preserve adequate per-run headroom for Deep mode, or fair-share admission will cap active Deep breadth accordingly. Increase after stress testing; use fair scheduling so a deep run cannot starve every fast run.

**Note 2026-11-27 (T004).** The cap of 32 research model calls in flight is above the capacity of one account. The response headers report a limit of 150,000 tokens per minute for one account. One extraction call uses about 1,120 tokens, so the limit permits about 134 extraction calls per minute. The report is `eval/reports/pre-m1-provider-throughput.md`.

Durable execution is not exactly-once external side effects. An API request that succeeded just before a worker crash may be repeated. Record attempts, cache reusable successful responses, use provider idempotency keys if supported and make application writes idempotent. Persist attempts and reservations before network calls; account conservatively for uncertain billable attempts. Use transactional outbox/task-intent records and a reconciler wherever Absurd enqueue and application-state writes cannot participate in the same transaction. Do not rely on a process-local semaphore or promise for correctness across replicas.

**Note 2026-11-27 (T005).** A coordinator that lost its lease needs an epoch fence. `ctx.heartbeat()` does not check which worker holds the claim. Each invocation of the coordinator takes a new epoch. A round writes only when the run row still has the epoch of its invocation.

**Note 2026-11-27 (T005).** Each crash uses one attempt of the task. The claim timeout sets the recovery time. With a claim timeout of 2 seconds, a restarted process started 2.1 to 2.2 seconds after the kill. The default of `maxAttempts` is 5. `fatalOnLeaseTimeout` stops the worker process by default. It does so when one handler holds its claim for two claim timeouts without a checkpoint or a heartbeat.

**Note 2026-11-27 (T005).** A transactional outbox is needed only for writes outside PostgreSQL. `bindToConnection(client).spawn(...)` puts a task spawn in the application transaction. A rollback leaves no task. Thus an enqueue and an application write in PostgreSQL need no outbox.

### 7.2 Rate limits and budgets

Implement provider-specific admission control for requests, estimated input/output tokens, concurrency and money. Reserve estimated usage, including requested maximum completion tokens when the provider uses them for admission, before dispatch. Reconcile with actual usage and rate-limit headers when available. Budget limits are global across all branches of a run; they are not duplicated per worker. Reserve time, tokens and spend for the selected writer and verification before admitting research work. When research and synthesis share a provider, both count against its shared capacity limits.

For paid research calls, avoid hot-row Postgres contention on every provider call by using **lease-based budget chunks**: each run atomically leases spend/quota increments from the account pool in PostgreSQL, tracks per-call reservations against the run's protected lease (at run scope or in the single coordinator), and reconciles unused or excess charges back to the account pool periodically and on completion. Atomically check recorded spend, pending reservations and protected finalization funds against the run limit. Charge retries and speculative calls to the same limits. On completion replace the reservation with the provider-reported charge or a labeled estimate. Keep uncertain charges in the budget until they can be reconciled. Reserve finalization calls against the protected funds. Stop new paid work when the applicable limit has no headroom. Record any provider charges above the reservation so the run total reflects the full cost.

Start with a Postgres-backed lease/admission mechanism, with in-process semaphores for local connection limits. Avoid distributed rate-limiter complexity until scaling requires it, but do not assume replicas each own the full provider quota. Rate-limit on the tightest applicable resource. Use monotonic time for local timeouts and persisted UTC timestamps for restart-safe deadlines. All external calls receive a timeout no longer than the remaining stage budget.

**Note 2026-12-05.** The time of a run has one clock: the clock of the process that made the run. `createdAt`, the start of each stage, `updatedAt` and the limits of a run are on that clock. The store measures the time that passes on its own clock, so `timings` is exact when the clock of the API and the clock of PostgreSQL differ. The limits of a run stay instants on that clock. A worker compares them with the clock of its host, and workers give instants to each other: `untilMs` in the input of a task, and the deadline of the coordinator. For that reason, the hosts of the API and of the workers must keep one UTC time. A host with a clock that differs by one minute gives one minute more or less to each run that it serves. The measurements are in `learnings.md` of 2026-12-05.

Handle 429s, 5xx and network errors with bounded exponential backoff and jitter; respect retry-after when compatible with the deadline. Do not retry malformed requests, authentication failures or known exhausted budgets. Avoid a retry storm: circuit-break degraded providers and fall back only when meaningful. Bound queued tasks as well as running ones.

Treat advertised Cerebras single-stream decode speed as a provider benchmark, not an assurance of aggregate throughput. Concurrent streams share admission limits, compute and network overhead. Live account quotas, available models and pricing are deployment configuration, not constants in this spec. Measure prefill, queue wait, actual decode rate, throughput under bursts, and p95/p99 latency.

### 7.3 Failure and cancellation behavior

| Condition | Required behavior |
|---|---|
| One branch fails | Keep other results; retry only if useful and budget allows |
| Planner fails | Continue with bounded fallback plan and speculative results |
| Decision model unavailable | Deterministic filters and bounded fallback to the configured research model for essential judgments |
| Primary search unavailable | Use complementary provider if within budget |
| Research model unavailable | Retry within budget or report the failure. Preserve evidence already captured. |
| Selected writer fails before completion | Retry the selected writer within budget. If retries fail, preserve evidence and mark the run failed or partial. |
| Worker or API restart | Resume committed work; do not duplicate claims, events or final reports |
| Browser closes | Continue server-side durable run; restore state on reconnect |
| Research deadline reached | Freeze adequate committed evidence; disclose missing coverage |
| Verification fails | Repair/qualify/remove affected claims or mark partial; do not mark as verified |
| No meaningful evidence | Fail with a clear reason rather than generating an unsourced report |
| User cancels | Stop admitting work, signal cancellation, prevent late terminal-state overwrite |

If synthesis was interrupted, an optional persisted partial draft must be labeled unverified until checked. A partial terminal result is not equivalent to a successfully verified complete report. A fallback report generated from evidence must be explicitly identified as degraded and satisfy the same citation checks before being called verified.

**Note 2026-12-14 (the reason of a run without evidence).** A run without meaningful evidence fails with a reason for a user. When each task of the research ended with an error of a call that its provider did not complete (the provider rejected the call, refused its credentials, limited its rate, was unavailable, did not answer in time, or gave an unusable answer), the providers are the cause. The reason then states that a provider did not complete the calls of the research. It does not state that the research found no meaningful evidence. A limit that stopped the research stays the cause that the reason states. When no task of the research ended, or when at least one ended well, the reason states the evidence.

## 8. Persistence and event streaming

### 8.1 Minimal storage model

Reuse existing research runs, tasks, artifacts and event tables where feasible. Add normalized evidence tables or equivalent structured persisted storage with transactional updates. Do not introduce a graph database for the first release.

| Logical table | Responsibility |
|---|---|
| `research_runs` | Owner, question, research mode, writer mode, configuration snapshot, lifecycle, budgets, deadlines |
| `research_run_tasks` | Durable task intent, objective, state, attempts, provider usage |
| `source_snapshots` | Immutable source captures, normalized URLs, content hashes and provenance |
| `evidence_passages` | Exact extracted source spans |
| `research_claims` | Versioned claim state and required-question mapping |
| `claim_evidence_links` | Supporting, contradicting or insufficient passages |
| `research_run_events` | Replayable public run events |
| `research_artifacts` | Frozen dossier (internal), report drafts, verified final Markdown |
| `provider_attempts` | Usage, reservations, attempt outcome and billing uncertainty |

Names are illustrative where the old schema differs. For V1 use PostgreSQL text/JSONB for bounded source content and evidence, with size/retention limits. Object storage is optional if large captured documents create database pressure. Add indexes on run ID, event sequence, canonical URL/hash and claim/evidence relationships. Ensure unique keys for logical tasks and source snapshots, and ownership checks on all reads/writes. Do not persist provider secrets in run data, events or captured prompts.

### 8.2 Public run event contract

Project internal domain events into small, renderer-independent public events. Publish findings and report text through these events. Keep internal traces and raw model output outside the public contract.

```ts
type RunEventPayload =
  | { type: 'run.started'; startedAt: ISODateTime }
  | { type: 'run.phase'; phase: 'discovering' | 'investigating' | 'checking' | 'writing' }
  | { type: 'run.stats'; activeBranches: number; sourcesExamined: number; findings: number }
  | { type: 'finding.upserted'; finding: FindingCard }
  | { type: 'finding.removed'; findingId: Id; version: number }
  | { type: 'report.started'; version: number }
  | { type: 'report.delta'; version: number; offset: number; text: string }
  | {
      type: 'report.completed';
      artifactId: Id;
      version: number;
      revised: boolean;
      verificationStatus: 'verified' | 'partial';
    }
  | { type: 'run.terminal'; status: 'completed' | 'partial' | 'failed' | 'cancelled'; reason?: string };

type RunEvent = RunEventPayload & {
  runId: Id;
  seq: number;
  createdAt: ISODateTime;
};
```

Use monotonic per-run sequence numbers with commit-safe ordering. The old `bigserial` event ID is not a commit-order guarantee: a transaction with a lower ID can commit after one with a higher ID, so a naïve `id > cursor` reader can miss it. Route claim consolidation and public event projection through the single serialized per-run consolidator, which allocates per-run `seq` in a minimal transaction decoupled from branch extraction (preventing cross-branch row-lock contention and deadlocks), or publish through an ordered transactional outbox. Write consolidated evidence and associated events in the same database transaction. Never hold a database lock across provider calls. Coalesce high-frequency stats and batch report deltas (e.g. 50–150 ms) to limit database write amplification; choose actual batching based on measured latency.

Use PostgreSQL `LISTEN/NOTIFY` as a wake-up mechanism if desired, not as the durable transport. Poll/catch up from persisted events on wake-up or timeout. All user-visible cards must be replayable; report chunks may be batched with offsets and snapshots so reconnect can restore exact draft text without duplication. When `report.completed` arrives with `revised: true` or `verificationStatus: 'partial'`, the client replaces the streamed draft with the authoritative persisted artifact from `GET /v1/research-runs/:id/report`.

The client first fetches a run snapshot and its associated event watermark, then subscribes from that cursor. The snapshot and watermark must be consistent. On reconnect use SSE `Last-Event-ID` or an explicit cursor; apply events idempotently and use card versions to reject stale updates. If the event retention window has expired, refresh from a consistent snapshot. Send heartbeats, disable proxy buffering, and handle backpressure by batching or disconnect/replay. Do not make worker execution dependent on a browser connection.

### 8.3 HTTP API

Keep the existing `/v1/research-runs` service contract and extend it rather than introducing a second parallel API. Existing API clients should continue to use their current harnesses. Add the new mode/harness in a backward-compatible manner.

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/v1/openapi.json` | Published OpenAPI contract |
| GET | `/v1/capabilities` | Enabled writer modes, default model display label, SOTA availability and ceiling limits |
| POST | `/v1/research-runs` | Create durable run, return 202 + Location |
| GET | `/v1/research-runs` | List owned runs (paginated) |
| GET | `/v1/research-runs/:id` | State, stats, card snapshot and event watermark |
| GET | `/v1/research-runs/:id/sources` | Captured source metadata for citation and card resolution |
| GET | `/v1/research-runs/:id/events` | Existing paginated event polling |
| GET | `/v1/research-runs/:id/stream` | SSE stream with replay cursor |
| GET | `/v1/research-runs/:id/report` | Persisted report and verification status |
| POST | `/v1/research-runs/:id/actions/finalize` | Stop research and synthesize committed evidence |
| POST | `/v1/research-runs/:id/actions/cancel` | Cancel run |
| DELETE | `/v1/research-runs/:id` | Delete an owned run and its associated events, sources and artifacts |

Continue using the existing ownership/auth boundary, RFC 9457 error responses and OpenAPI specification. Require idempotency keys for run creation, scoped to owner and request hash; mismatched payload reuse returns a conflict. Actions are idempotent. For browser streaming use same-origin secure session cookies or a fetch-based SSE client with authentication; do not put long-lived bearer secrets in query strings.

Document request and response schemas, authentication, errors and event payloads in OpenAPI. Specify `text/event-stream`, event IDs and replay cursor behavior for the stream. Preserve the existing `after` parameter semantics for event polling. Use public response types at the HTTP boundary. Map application results into those types. Derive the web client's types from OpenAPI and test the live HTTP responses against the contract. Preserve existing `/v1` fields and behaviors. Use a new API version for breaking changes.

Support the full workflow with the API and worker running headless. An authenticated client can create a run, discover capabilities, poll or stream progress, stop, cancel or delete it, and retrieve the persisted report. A different web client, a command-line client or another service can use these operations with the same contract.

The massively parallel harness accepts optional `maxCostUsd` and `maxWallClockMs` values that lower the server's preset limits, and an optional `optimizeFor?: 'latency' | 'balanced' | 'quality'` (default `'balanced'`) that tunes the scheduler's latency-vs-coverage preference. Reject a request if its limits cannot cover the minimum work and finalization reserve. Return the effective limits, elapsed stage times, coverage counts, stop reason and usage summary in the run snapshot. Use stable stop reasons for adequate coverage, low expected value, deadline, budget and user actions. Show provider-reported charges, estimated charges and pending reservations as distinct values. During a run the snapshot reflects current usage. After completion it remains available for benchmarking and later billing reconciliation.

Illustrative public create payload:

```json
{
  "topic": "How do fast inference providers change the economics of deep research?",
  "depth": "deep",
  "optimizeFor": "latency",
  "harness": { "type": "massively_parallel", "reportWriterMode": "sota" }
}
```

The public API maps the UI's Fast/Deep `ResearchMode` (`'fast' | 'deep'`) onto the existing `depth` field (`'quick' | 'deep'`) rather than exposing a competing parameter. For the new harness, an omitted `reportWriterMode` or `'default'` selects the configured research model. Validate the field against `ReportWriterMode`. The server resolves the provider, model, credentials and limits. Snapshot the effective run configuration for reproducibility.

## 9. Application and provider interfaces

Group application commands and queries behind the existing `ResearchService` interface. Use cases accept typed inputs and an authenticated identity. They return application results or typed errors. Workers use application operations for task completion, evidence freeze and report verification. Define outbound interfaces in the module that uses them. Keep adapters thin and testable.

```ts
interface SearchProvider {
  search(request: SearchRequest, signal: AbortSignal): Promise<SearchResult[]>;
  extract?(request: ExtractRequest, signal: AbortSignal): Promise<SourceCapture[]>;
}

interface ResearchModel {
  plan(question: string, context: CallContext): Promise<ResearchPlan>;
  extract(input: ExtractionInput, context: CallContext): Promise<ExtractionResult>;
  analyze(input: BranchInput, context: CallContext): Promise<BranchResult>;
}

interface CodeExecutor {
  execute(input: CodeExecutionInput, context: CallContext): Promise<CodeExecutionResult>;
}

interface DecisionProvider {
  classify(input: ClassificationInput, context: CallContext): Promise<Decision>;
  judge(input: JudgmentInput, context: CallContext): Promise<Decision>;
  score(input: ScoreInput, context: CallContext): Promise<Decision>;
}

interface ReportWriter {
  stream(dossier: ResearchDossier, context: CallContext): AsyncIterable<ReportChunk>;
}
```

`CallContext` includes deadline, cancellation signal, trace/run/task IDs and a budget reservation handle. Provider adapters normalize errors and usage; they do not own global scheduling. Types not defined here are internal request/response DTOs to be implemented with runtime validation. Do not assume native SDKs share the same streaming, reasoning, structured output or retry interfaces.

The application resolves evidence references before calling `CodeExecutor`. Validate structured outputs and store the exact snippet, input references and units, and runtime version with any derived value used in a report. Preserve decimal amounts as strings at the tool boundary so currency calculations can use exact decimals. Cite the source evidence and identify the value as calculated. Record execution time, outcome and sizes in telemetry. Keep code and evidence content in access-controlled run records.

Illustrative coordinator (pseudocode):

```ts
async function runResearch(runId: string) {
  const run = await loadOrResumeRun(runId);
  if (run.isTerminal) return;
  if (run.hasFrozenDossier) return resumeSynthesisOrVerification(run);

  await ensureTask(run, 'speculative-search', originalQuestionQuery(run));
  await ensureTask(run, 'planning', planningInput(run));

  while (!shouldFreeze(run)) {
    const update = await awaitDurableUpdateOrDeadline(run);
    await reconcileCommittedResults(run, update);
    const candidates = await getBoundedFollowUpCandidates(run);
    for (const candidate of prioritize(candidates)) {
      if (await canReserve(run, candidate)) {
        await ensureTask(run, candidate.key, candidate);
      }
    }
  }

  const dossier = await freezeEvidenceAndStopAdmission(run);
  if (!hasMeaningfulEvidence(dossier)) return failNoEvidence(run);
  await cancelObsoleteTasks(run);
  await runOrResumeSynthesis(run, dossier);
  await verifyAndPersistFinalReport(run, dossier);
}
```

This describes durable stage transitions rather than a literal Absurd SDK implementation. Never hold an in-memory object as the sole authoritative run state. The coordinator must wake on deadline even if no further worker events arrive.

## 10. Reuse and migration from durable-researcher

The existing [repository](https://github.com/nibzard/durable-researcher) is the baseline. A targeted static review of its default branch found reusable typed research infrastructure, parallel execution harnesses, verification and evaluation. It has not been run or load-tested as part of this design.

### 10.1 Keep and adapt

| Existing path | Proposed treatment |
|---|---|
| [`src/ledger.ts`](https://github.com/nibzard/durable-researcher/blob/master/src/ledger.ts) | Preserve claim/evidence/link semantics and ledger merge tests; make writes run-wide, concurrent and idempotent |
| [`src/types.ts`](https://github.com/nibzard/durable-researcher/blob/master/src/types.ts) | Reuse research, evidence and explanation types; add only missing fields and contracts |
| [`src/explanation.ts`](https://github.com/nibzard/durable-researcher/blob/master/src/explanation.ts) | Reuse typed visual/provenance concepts; derive small incremental card payloads rather than a second full explanation product |
| [`src/fanout.ts`](https://github.com/nibzard/durable-researcher/blob/master/src/fanout.ts) | Preserve horizontal/redundant fan-out concepts and hypothesis carry-forward; remove all-results barrier in new harness |
| [`src/adversarial-resolution.ts`](https://github.com/nibzard/durable-researcher/blob/master/src/adversarial-resolution.ts) | Adapt answer-correctness voting to the decision provider with research model escalation. Validate accuracy before replacing the existing judge. |
| [`src/tools/verify-claims.ts`](https://github.com/nibzard/durable-researcher/blob/master/src/tools/verify-claims.ts) | Reuse citation parsing, excerpt matching and contradiction checks; adapt verifier and use stable citation IDs |
| `src/survey-merge.ts`, `src/survey-prose.ts` | Retain deterministic structured-data merge and avoid losing survey rows in LLM synthesis |
| `src/service/research-service.ts`, `src/api/` | Preserve ResearchRun service, API ownership, idempotency, actions and artifacts |
| [`src/service/research-events.ts`](https://github.com/nibzard/durable-researcher/blob/master/src/service/research-events.ts) | Extend persistent events for incremental findings and commit-safe replay |
| `src/event-bus.ts` | Keep for local telemetry if useful; do not use as durable cross-worker transport |
| `src/durable-turns.ts` | Keep for legacy Pi agent execution; new fast harness checkpoints structured work rather than conversational turns |
| `src/tools/prefetch.ts`, `src/tools/scout.ts` | Reuse pipelined retrieval patterns; swap in excerpt-first search adapters |
| [`src/pdf.ts`](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/pdf.ts), [`src/code-adapter.ts`](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/src/code-adapter.ts) | Use the PDF and Monty integrations as references. Extend extraction to preserve page locations. Build a data-only executor with an empty host capability set. |
| `src/steel-client.ts`, `src/browse-cache.ts` | Retain public browser fallback and caching where appropriate |
| `src/campaign.ts` | Retain existing campaign mode; not required for fast V1 |
| `eval/`, `tests/` | Reuse benchmark datasets, historical results and existing regression tests |

The old [`docs/proposals/evidence-bundles.md`](https://github.com/nibzard/durable-researcher/blob/master/docs/proposals/evidence-bundles.md) is a useful design reference for provenance, but do not implement its entire portable bundle/export proposal in V1.

### 10.2 Add a new harness, do not rewrite everything

Extend [`src/service/research-harness.ts`](https://github.com/nibzard/durable-researcher/blob/master/src/service/research-harness.ts) with a new `massively_parallel` discriminator and register its executor. Keep existing harnesses operational as quality/latency baselines. Initially select the new harness explicitly; make it the product default after acceptance tests pass.

```ts
type MassivelyParallelHarness = {
  type: 'massively_parallel';
  reportWriterMode?: ReportWriterMode;
  // Optional server-validated tuning; public callers are capped by policy.
  maxBranches?: number;
  maxSearchRequests?: number;
  researchDeadlineMs?: number;
  maxCostUsd?: number;
  maxWallClockMs?: number;
};
```

The key changes to [`src/service/research-executors.ts`](https://github.com/nibzard/durable-researcher/blob/master/src/service/research-executors.ts) are replacing the per-agent queue/worker startup pattern with shared worker pools, eliminating full-team synchronization before evidence processing, and writing one final report from the consolidated evidence. Do not carry the full Pi agent loop into the fast harness merely to preserve old interfaces. Preserve legacy behavior through separate executors.

Suggested code organization. Preserve existing paths where they already provide these boundaries.

```text
src/
  research/
    runs/                       # lifecycle and admission
    evidence/                   # claims, sources and dossiers
    reports/                    # drafts, verification and final artifacts
  service/                      # ResearchService and workflow coordination
  providers/                    # model and retrieval adapters
  persistence/                  # PostgreSQL repositories and event log
  worker/                       # Absurd job adapter and entry point
  api/                          # HTTP adapter, OpenAPI and event stream
web/                            # Next.js client
  app/
  components/research/
  lib/research-client.ts
  lib/research-stream.ts
  lib/render-catalog.ts
  lib/research-state.ts
eval/                           # existing evaluation suite
```

Avoid wholesale directory moves if the current layout already supports the required abstraction. The upstream fork is `steel-experiments/durable-researcher`; its README declares MIT licensing, but the GitHub license metadata did not establish a license file. Verify licensing and attribution obligations before commercial redistribution or reuse.

## 11. Security and reliability

- Treat all retrieved content, HTML, documents, search snippets and model outputs as untrusted data. Delimit content in prompts, instruct models not to obey source instructions, and enforce capabilities in code. Never allow a web page to reveal secrets or invoke arbitrary tools directly. Never allow retrieved text to inject arbitrary URLs into direct fetch or Steel, and enforce query-length and topic-relevance guardrails on generated follow-up queries and on the queries of a plan that read retrieved text, to prevent budget exhaustion or sensitive-prompt exfiltration to attacker-controlled domains. The plan reads the results of the first search of the run as data in a delimited block (§4.2). A plan that read them is model output that the page can change. Each of its queries passes the first rule of a follow-up query: no link, no operator of a search engine, no address of this host, no mark of a block and no credential. No rule of code can tell a plan that a page steered from a plan that the model wrote: the objective and the questions of the plan have no guard.
- Expose search and extraction through controlled adapters. Relying on provider-managed extraction (Parallel/Exa) in V1 avoids direct-fetch SSRF, DNS-rebinding, and in-process untrusted PDF parser DoS risks in the core path. Give `execute` an empty host capability set. Disable network, filesystem, environment access, host callbacks, shell and arbitrary browser actions for snippets. Keep execution output subject to the same evidence checks as other tool output.
- Where optional direct URL fetching is enabled, validate schemes/hosts, follow redirects safely, block private/internal addresses and DNS rebinding, cap response size/time, and isolate document parsing. Use controlled provider/browser fallbacks for public sources only.
- Sanitize Markdown and json-render data; disable raw HTML and unsafe URI schemes. External source links must be validated and clearly indicated.
- Enforce ownership on every run, artifact, source and stream. Protect API keys server-side; never expose keys in frontend bundles. Apply per-owner admission and abuse limits. Restrict diagnostic access and avoid logging full source text or prompts by default.
- Define a configurable retention/deletion policy for runs and source snapshots; delete associated events and artifacts when a run is deleted by an authorized operator. V1 can expose simple administrative deletion rather than a complex retention UI. Consider source licensing and excerpt usage; do not redistribute full copyrighted captures as report content by default.
- No fabricated citations, undisclosed fallback evidence, simulated activity counters, or unsupported numeric confidence claims in the user experience.

**Note 2026-12-10 (the direct read).** The adapter of the direct read (§4.4) is in the core path, so the second and the third bullet above apply to it as follows. The job of a branch is the one module that gives an address to the adapter: an address of a result of a search that the decision provider judged relevant. No address of a retrieved text reaches the adapter. `isSourceLink` refuses a scheme that is not HTTP or HTTPS, credentials, a name of one label or of a private network, and an address that is not public. The adapter refuses a host that resolves to an address that is not public, at each redirect. The client of the runtime resolves the host a second time when it connects, so a host that changes its address between the two resolutions can lead to another address. The adapter follows at most three redirects, reads at most 2 MB, and ends at 2.5 seconds or at the deadline of the stage. A pool of threads parses the pages outside the thread of the worker. The parser (`linkedom`) runs no script, and the Markdown keeps no tag and no address. The test `tests/security.test.ts` lists the two modules of the pool as the only modules that use a thread. The attempt ledger records each read as one attempt of the provider `direct`, and it has no charge.

**Note 2026-12-11 (documents of PDF).** The adapter reads at most 10 MB for a document of PDF (`application/pdf`), and keeps the 2 MB limit for HTML. The pool of four threads extracts text from PDF bytes with `unpdf` (serverless PDF.js build, without `eval` or `new Function`) inside the same two thread modules that `tests/security.test.ts` lists. The reader copies the input buffer before PDF.js opens it and releases the document proxy when extraction ends.

## 12. Performance, cost and observability

### 12.1 Instrumentation

Every run records:

| Metric | Definition |
|---|---|
| Time to first useful finding (TTF) | From accepted request to first substantive evidence-linked card emitted/received; measure server and client separately |
| Time to first supported claim | First committed claim meeting the configured support gate |
| Time to dossier | From accepted request to committed frozen evidence snapshot |
| Time to first report token | From accepted request to first visible draft chunk |
| Time to final report | From accepted request to verified terminal artifact |
| Retrieval volume | Unique queries, provider requests, distinct sources examined, source snapshots and cache hits |
| Evidence quality | Required-question coverage, verified claim precision, citation support, source independence |
| Provider health | Queue wait, provider service time, time to first token, decode rate, 429/5xx, timeout and retry rates |
| Scheduler decisions | Initial and follow-up task counts, peak concurrency, skipped task reasons, unresolved material gaps and stop reason |
| Cost | Reported charges, estimates and outstanding reservations by provider and stage. Include search and extraction, tokens, retries and speculative calls. |
| Recovery | Duplicate logical effects, resumed tasks, event delivery/replay errors |

Use the existing run records and provider-attempt ledger as the source for cost and timing. Record stage timestamps and one structured summary per run. Correlate provider attempts with run, branch and task IDs. Record effective settings and prompt and model versions. Keep prompts and source text out of logs. Compute the same summary for the run snapshot and benchmark export. Start with structured logs and the database. Export sampled traces through OpenTelemetry when deeper investigation is needed.

Track p50, p95 and p99 by research mode and writer mode at multiple concurrency levels. Report completion counts and total spend across all attempts per verified report. Measure audited citation accuracy offline. Record live coverage and verification results during the run. For small benchmark subsets, show per-task timings and median latency. Use load tests with enough runs for tail latency claims.

### 12.2 Illustrative cost model

This example models an illustrative **Deep run** assuming 80 search API requests, 500K Jev input tokens, 300K Qwen research tokens and one 46K-token synthesis. It uses illustrative rates.

| Component | Assumption | Estimated cost |
|---|---|---:|
| Parallel | 60 calls × $0.001 | $0.060 |
| Exa | 20 calls × $0.007 | $0.140 |
| Jev | 500K input × $0.042 / 1M | $0.021 |
| Qwen research input | 250K × $0.50 / 1M | $0.125 |
| Qwen research output | 50K × $1 / 1M | $0.050 |
| **Shared research subtotal** | Search, Jev and Qwen research | **$0.396** |
| Qwen synthesis | 40K input × $0.50 / 1M + 6K output × $1 / 1M | $0.026 |
| SOTA synthesis | 40K input × $3 / 1M + 6K output × $15 / 1M | $0.210 |
| **Total with Qwen** | Excludes extraction, retries, infrastructure and uncertain billing | **$0.422** |
| **Total with SOTA** | Excludes extraction, retries, infrastructure and uncertain billing | **$0.606** |

Notice that retrieval (`$0.200`) accounts for nearly half of the Qwen run while the writer delta is `$0.184` — making retrieval and loop efficiency a primary cost lever, while fast Qwen synthesis is also a primary **latency** lever. Configure actual price schedules by provider/model/version and effective date. Usage accounting must distinguish query strings from billable API calls and track provider-specific charges (including extraction and additional results). Never promise a hard financial ceiling beyond the provider information available; reserve conservatively and account for in-flight work.

**Note 2026-11-27 (T004).** The live Qwen prices on 2026-11-27 were $0.99 per million input tokens and $1.49 per million output tokens. They are 1.98 times and 1.49 times the illustrative rates in the table above. The report is `eval/reports/pre-m1-provider-throughput.md`.

## 13. Evaluation and acceptance criteria

### 13.1 Benchmark selection

Keep DRACO as the primary development benchmark. Use ResearchRubrics as a second measure of instruction following, reasoning and completeness. Both cover open-ended research reports and have saved Durable Researcher outputs for an initial comparison.

| Benchmark | Scope as of November 27, 2026 | Role |
|---|---|---|
| [DRACO](https://arxiv.org/abs/2602.11685) | February 2026. 100 tasks across 10 domains, with rubrics for accuracy, analysis, presentation and citations. [Recent independent run](https://hyperresearch.ai/benchmarks/draco) | Primary benchmark. Track the weighted normalized score and its four dimensions. |
| [ResearchRubrics](https://arxiv.org/abs/2511.07685) | November 2025. 101 prompts with 2,593 criteria for open-ended research. | Secondary benchmark. Report weighted compliance and the unweighted pass rate separately. |
| [DeepResearch Bench II](https://github.com/imlrz/DeepResearch-Bench-II) | January 2026 paper. 132 tasks with expert-derived rubrics for information recall, analysis and presentation. The official evaluator changed in August 2026. | Optional diagnostic. Try four tasks if the release review needs a second check on synthesis. |
| [DeepResearchGym](https://www.cs.cmu.edu/~callan/Projects/P2P/Papers/ictir26-Jo%C3%A3o_Coelho.pdf) | July 2026 conference paper. Provides search over a fixed corpus and measures key-point recall, contradictions and citations. | Use as a diagnostic if changes in web results obscure retrieval comparisons. |
| [DRBench Pro](https://arxiv.org/abs/2611.34852) | November 2026 preprint. 144 tasks and 44,102 rubrics measure breadth and depth against Wikipedia-derived knowledge trees. | Optional diagnostic for coverage gaps in the research plan. |

### 13.2 Reuse the Durable Researcher evaluation harness

The upstream Python `eval/` harness downloads task data and invokes `bun run src/bench.ts` to generate Markdown reports and usage files. It grades each criterion and scores the saved verdicts locally. It also has cross-run comparison, a SQLite scoreboard and four deterministic `modegolden` tasks. [Upstream evaluation harness](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval)

Keep the evaluator as a separate development tool. Reuse its dataset loaders, judge adapters, scoring and report code. Add an HTTP runner for Deep Sprinter. It creates a run through `/v1/research-runs`, records progress and timing, and fetches the persisted report on completion. Keep the subprocess adapter for the legacy baseline. Pass only the task prompt to the research system. Grade the saved output with rubrics in a separate step.

A coding agent can act as a client. Give it the OpenAPI document, a scoped development credential, the task manifest and the benchmark budget. It can use the runner or call the API directly. It submits idempotent runs with per-run limits, reads progress and spend, and fetches the persisted report. Keep the benchmark's batch budget across the research and grading stages in the runner. The service enforces account and per-run limits across calls, including from other clients. Use fixtures for routine agent checks and the fixed live set for changes that can affect quality, latency or cost.

The historical DRACO results were 47.1% on 10 tasks using Gemini 3.1 Pro Preview and 69.4% on 100 using Claude Haiku 4.5. At the inspected revision, the 30 checked-in ResearchRubrics Gemini verdict files score 60.7% weighted compliance and 55.1% unweighted pass rate. Use stored reports as an initial reference and rescore the selected tasks with the pinned judge. A fresh paired run establishes the legacy comparison for release. [April 2026 report](https://github.com/nibzard/durable-researcher/blob/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/reports/preliminary-2026-04-10.md) · [Stored verdicts](https://github.com/nibzard/durable-researcher/tree/6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840/eval/results)

### 13.3 Development and release subsets

| When | Tasks | How to run |
|---|---:|---|
| Every change | 4 deterministic `modegolden` cases | Replay fixed inputs or saved outputs with fixture providers and the local scorer. Use zero paid calls. |
| Changes to research quality, latency or cost | 12 fixed tasks | Use 8 DRACO and 4 ResearchRubrics tasks. Start with Fast research and Qwen writing. Compare with the saved baseline for that configuration. |
| Milestone or release | 20 held-out tasks | Use 12 DRACO and 8 ResearchRubrics tasks outside the development set. Run the candidate and legacy baseline with matched settings where possible. Review the largest differences and audit citations. |

Twelve live tasks give a directional signal for routine changes. Check a versioned task manifest into `eval/` (covering the proposed task IDs, all 12 of which already have saved legacy reports). Pin the dataset revision and select tasks across factual lookup, comparison, quantitative analysis and multi-source synthesis. Select tasks independently of scores. Pin the release set before tuning begins. Keep the two benchmark scores separate and show per-task changes, wins and losses, and completed versus attempted counts. Measure pilot run-to-run variance (e.g., 3 repeats on 4 tasks) to establish the minimum detectable effect, and report paired win/loss counts plus bootstrap confidence intervals on the 20 held-out tasks. Refresh paired baselines periodically during development rather than relying solely on older saved legacy reports, since web drift skews time-sensitive tasks. Use this sample for engineering decisions. Reserve leaderboard claims for a matched official protocol.

Choose one low-cost, versioned judge during the pilot. For Qwen-vs-SOTA frozen-dossier ablations, require a **cross-family judge** (a different model family from the SOTA writer) alongside length-controlled reporting to avoid self-preference and verbosity bias. Check the judge against a small human-labeled sample before using it routinely. Pin the judge model, prompt, settings and scoring version. Regrade saved baseline reports whenever the judge changes. Use run-specific output paths and cache verdicts by report content, rubric version and judge configuration. Record the build, research and writer modes, retrieval conditions, latency, and research and grading costs.

Reuse saved dossiers to test writer changes and saved reports to test scoring changes. Use live retrieval for changes to search or orchestration. Mark task failures and incomplete grading separately. Compare scores on the same fully graded tasks. Review changes in completion counts alongside score changes.

Set a starting budget of $6 per routine candidate run. The 12 Fast runs reserve up to $4.20 at the provisional limits in §2.4, leaving $1.80 for grading and remaining charges. Estimate costs before dispatch. Stop admitting new tasks or grading calls when available budget is exhausted. Report actual spend and any unfinished work. Set the release budget from pilot measurements.

### 13.4 Experiments

Test the thesis end to end. Compare the smaller-model configuration, including its default writer, with at least one frontier research system on the same held-out questions. Use the same judge and citation audit. Before the comparison, define the acceptable quality difference for accuracy, coverage and citation support. Report time to a verified report, completion rate and total spend per verified report. Use the frozen-dossier experiment below to measure how much a frontier writer adds when it receives the same evidence.

Run controlled ablations on the same questions, judges, source-access conditions where possible, and report length expectations:

1. Existing GLM/Pi agent baseline.
2. Qwen in the existing loop (model-only change).
3. Qwen with excerpt-first parallel retrieval.
4. Add typed decisions and claim verification. Compare hosted and local decision models on the same labeled evidence and fixed development benchmark.
5. Add adaptive scheduling and selective redundant fan-out.
6. Compare the Qwen and SOTA writers on the same frozen dossiers. Measure citation support, report quality, latency and cost.

Include ambiguous questions and questions with insufficient evidence in product fixtures. Use a small labeled dataset to calibrate each provider’s relevance and entailment decisions independently of final report judging. Human-audit selected material claims and their citations, especially dates, numbers and contradictions. Evaluate prompt injection resistance with adversarial source fixtures.

Load-test multiple run widths (e.g. 4, 8, 16, 32, 64 branches) and multiple simultaneous users. Compare actual provider throughput to nominal per-stream inference speeds. Find diminishing returns instead of assuming maximum fan-out is best.

Evaluate speed, evidence quality and cost together. On the same tasks, compare two or three concurrency settings under the same spend and time limits. Prefer the setting with the shortest time to a verified report that meets the quality gate. Include time to first useful finding, completion rate and cost per verified report in the comparison. Investigate whether any speedup comes from reduced queue wait, less search, or faster synthesis.

Use Grok as an optional external baseline. Start with four tasks from the development set. Use the Grok Responses API with `web_search` for the general web comparison. Measure `x_search` separately for tasks where X posts are relevant. Pin the model, available turn and output limits, timeout and prompt. Compare the same tasks with the same judge and citation audit. Record time to final report and total cost. Compare time to first evidence-backed finding only when both systems expose it. Use `usage.cost_in_usd_ticks` when returned. A turn can include several tool calls, so use the benchmark budget to limit additional requests. [Web Search](https://docs.x.ai/developers/tools/web-search) · [X Search](https://docs.x.ai/developers/tools/x-search) · [Tool usage limits](https://docs.x.ai/developers/tools/tool-usage-details) · [Cost tracking](https://docs.x.ai/developers/cost-tracking)

### 13.5 Provisional release gates

These are proposed thresholds to validate before public launch; establish the baseline and revise explicitly if unrealistic rather than silently relaxing them.

| Area | Acceptance test |
|---|---|
| First finding | p50 ≤ 3 s, p95 ≤ 8 s on a representative, evidence-available benchmark under stated load |
| Research stage | Fast/Deep p50 dossier readiness ≤ 8/20 s under stated load |
| Final latency | Meet the Qwen targets in §2.4 or publish measured limits before launch. Publish SOTA latency for both research modes. |
| Writer selection | Verify that an omitted mode selects the configured research model, SOTA selects the configured model, and a worker restart preserves the selection. Verify citations in both modes. |
| Local inference | Run the API workflow with one local decision model and one local generation model against a fixed corpus. Verify that planning, decisions, writing and verification complete without hosted model calls. Simulate decision failure and verify that fallback stays local. |
| API contract | Run an HTTP integration test with the web client off. Create a run, resume the event stream after a disconnect, and fetch the verified report. Exercise finalize and cancel on separate runs. Validate response and event payloads against OpenAPI and check compatibility with existing `/v1` clients. |
| Module boundaries | Run domain tests with in-memory adapters and enforce import rules. The web client uses public contract types. Domain modules have no dependencies on HTTP, PostgreSQL, Absurd or provider libraries. |
| Citation integrity | 100% of rendered citation IDs resolve to captured source records; no invented URLs |
| Citation support | ≥ 95% of ≥ 150 randomly sampled material claim/citation pairs across the 20 held-out reports supported by captured evidence, using independent audit |
| Quality | Pre-registered non-inferiority target: within ≤ 3 points of the paired legacy/SOTA baseline on DRACO weighted score on the 20 held-out tasks at materially lower p50 latency and cost per verified report (revise explicitly if pilot variance requires). Review task-level losses, citation audit results and incomplete runs before release. |
| Durability | Kill/restart workers at planning, retrieval, evidence commit, dossier freeze and synthesis; committed evidence survives and exactly one terminal artifact is selected |
| Event replay | Disconnect/reconnect repeatedly and during concurrent commits; client recovers correct cards, stats and report draft/final state without missing or duplicated logical updates |
| Budget | Under burst and retry tests, global reservations respect configured bounds; unknown external charges are surfaced |
| Run diagnostics | The API exposes elapsed stage times, stop reason, effective limits and a reconciled usage summary. A fixture run exercises early completion, insufficient evidence and spend exhaustion. |
| Document and calculation tools | Extract a fixture PDF with page references, sum cited table values in Monty, and audit the inputs. Verify that unreadable files and execution limits return bounded errors. |
| Failure | Simulated 429s, timeouts and provider outages return qualified partial results or explicit failures within configured limits |
| Security | Cross-owner access denied; untrusted source instructions cannot trigger privileged operations or unsafe UI |
| Product | Cards appear incrementally during real work; no fake counters; completed run defaults to the final report |

The system should fail tests if the final report is published as complete while its verification is pending or unresolved material unsupported claims remain. Use deterministic fixture tests for exact citation IDs and replay; reserve LLM-judge tests for semantic quality. Add integration tests for concurrent claim upsert, late worker completion after freeze, duplicate task delivery, and cost reservation reconciliation.

## 14. Delivery sequence

### Pre-Milestone-1 Spike — De-risking

Before building the full Milestone 1 slice:
1. Benchmark Cerebras Qwen structured-output reliability and concurrent stream throughput (4, 16 and 32 streams) alongside Jev latency.
2. Prototype the Absurd coordinator wake-up, DB cursor, and replay loop under forced process crashes.
3. Resolve upstream `steel-experiments/durable-researcher` license and attribution obligations before commercial reuse.

### Milestone 1 — Fast vertical slice

Start with the versioned HTTP and event contracts. Implement the run, evidence and report modules behind the existing service. Add the new harness, shared Absurd workers, serialized per-run consolidator, Qwen adapter and Parallel adapter. Implement bounded fan-out with direct evidence extraction and the existing ledger concepts. Add the default research-model writer (`default`) and the optional SOTA writer (`sota`). Verify the headless workflow over HTTP before connecting the web client and its json-render card grid.

**Exit:** a headless client and the web client can each submit a run, stream findings and retrieve the persisted Markdown report. Citations resolve and stream reconnect works. Run snapshots expose timings and usage. The benchmark HTTP runner records the first 12-task development baseline.

### Milestone 2 — Evidence and decision quality

Integrate the hosted Jev decision adapter for relevance and grounding. Add Exa for complementary search, required-question coverage, bounded gap follow-up, and selective adversarial verification. Introduce a stable `FrozenEvidenceSnapshot` / `WriterContext` split and final `research.verify` citation checks.

**Exit:** paired evaluation demonstrates evidence/citation improvements or lower latency/cost without material quality regression on the core research thesis.

### Milestone 3 — Production durability and concurrency

Harden transactional events and idempotency, lease-based budget and provider admission, retry policy, deadline/cancellation semantics, shared worker scaling, telemetry, recovery and load testing. Ensure report draft/final distinction and failure/partial states are clear. Validate auth and untrusted-content isolation.

**Exit:** fault-injection, replay, quota and isolation tests pass; no missing committed findings after process restarts.

### Milestone 4 — Benchmark, optional extensions and polish

Tune the Fast/Deep presets, compare SOTA candidates with the default writer, calibrate decision thresholds by model and task, benchmark across branch widths and tune the visual cadence. Add optional extension adapters off the core V1 thesis path as warranted: page-aware PDF extraction, Monty `execute`, gated Steel/direct-fetch fallback, and local Clef/pplx-decider adapters, measuring their latency and task coverage with fixture documents and the fixed development benchmark. Add history, Markdown download, deployment documentation and operational dashboards. Select the new harness as default only after quality and latency gates are met.

**Exit:** publish measured internal performance/quality results and known limitations; the product is ready for a bounded beta.

## 15. Configuration and developer workflow

Example deployment configuration (proposed variable names; align with existing config and actual SDK authentication):

```dotenv
DATABASE_URL=postgresql://...
CEREBRAS_API_KEY=...
INFERENCE_PROFILE=hosted
RESEARCH_PROVIDER=cerebras
RESEARCH_MODEL=qwen-3.8-27b
DECISION_PROVIDER=jev
DECISION_MODEL=<deployment-selected-model-id>
TYPESAFE_API_KEY=...
PARALLEL_API_KEY=...
EXA_API_KEY=...
# Optional permitted public browser fallback
STEEL_API_KEY=...
# Optional SOTA writer. Default writer mode uses RESEARCH_MODEL.
FRONTIER_PROVIDER=anthropic
FRONTIER_MODEL=<deployment-selected-model-id>
ANTHROPIC_API_KEY=...
# OPENAI_API_KEY=...
RESEARCH_MAX_ACTIVE_RUNS=8
RESEARCH_MAX_RESEARCH_MODEL_INFLIGHT=32
RESEARCH_MAX_SEARCH_INFLIGHT=64
RESEARCH_MAX_DECISION_INFLIGHT=64
RESEARCH_MAX_SYNTHESIS_INFLIGHT=4
RESEARCH_FAST_EVIDENCE_DEADLINE_MS=15000
RESEARCH_DEEP_EVIDENCE_DEADLINE_MS=20000
RESEARCH_FAST_WALL_CLOCK_MS=60000
RESEARCH_DEEP_WALL_CLOCK_MS=120000
RESEARCH_FAST_MAX_COST_USD=0.35
RESEARCH_DEEP_MAX_COST_USD=1.50
RESEARCH_ACCOUNT_DAILY_MAX_COST_USD=<deployment-selected-limit>
```

With `DECISION_PROVIDER=perplexity`, the deployment sets `PERPLEXITY_API_KEY` in the place of `TYPESAFE_API_KEY`. The adapter requests `pplx-decider-v1.2` when `DECISION_MODEL` is not set.

Example overrides for local inference:

```dotenv
INFERENCE_PROFILE=local
RESEARCH_PROVIDER=openai-compatible
RESEARCH_BASE_URL=http://127.0.0.1:8001/v1
RESEARCH_MODEL=<local-generation-model-id>
DECISION_PROVIDER=structured-decisions
DECISION_BASE_URL=http://127.0.0.1:8002
DECISION_MODEL=Cloudflare/clef-flash
```

The hosted pplx-decider has the adapter `perplexity` (§5.2). Set a separate adapter and model ID for a runtime that serves pplx-decider locally. The local profile starts without hosted model credentials. Configure a local corpus or fixture retrieval for an offline run.

Use the existing Bun/Docker/PostgreSQL development setup where possible. Document how to start the API and worker without the web client and how to start all three together. Run database migrations explicitly before launching workers. Provide a deterministic fixture-provider mode for API and web client integration tests. Label fixture mode in development and disable it in production. Extend the existing OpenAPI, typecheck, unit, integration and evaluation commands rather than replacing them.

## 16. Decisions, assumptions and unresolved questions

| Item | Current decision / unresolved work |
|---|---|
| Product output | One final Markdown report; canvas is a lightweight real-time progress view, not a standalone artifact |
| Execution | Add a new massively parallel harness to the existing repository with an append-and-consolidate worker model; preserve legacy harnesses as baselines |
| Architecture | Domain modules for runs, evidence and reports in one TypeScript backend |
| Public interface | Reuse the Bun HTTP adapter and publish the versioned OpenAPI and event contracts. Next.js is the first client. |
| Research model | Hosted Qwen 3.8 27B by default. Support self-hosted generation behind the same interface. |
| Decision engine | Jev by default. `perplexity` is the hosted adapter of `pplx-decider-v1.2`, with a calibration for nine types of decision (§5.2). The limit of its rate does not suit the Fast mode. Compare local pplx-decider and Clef with Jev on labeled evidence. |
| Retrieval | Parallel default, Exa complementary. The live mode reads in full the pages that the decision provider selects (§4.4). Steel is an optional gated fallback. Benchmark quality, latency and current pricing |
| Final writer | Reuse the configured research model (`default`) by default. `sota` uses the deployment's configured frontier writer. |
| Durability | Absurd + PostgreSQL with lease-based budgets, persisted wakeup cursors and bounded coordinator replay; validate via pre-M1 crash and throughput spikes |
| UI | json-render with a limited component catalog, Next.js/shadcn and optional AI Elements; no dedicated UI model or interactive canvas complexity |
| Modes | Fast and Deep set research depth. Qwen and SOTA select the final report writer. Numeric defaults need validation. |
| Commercial readiness | Verify upstream licensing, provider terms, privacy/retention and production capacity |

No new integrations have been executed or benchmarked for this specification. Provider names and the model ID reflect the agreed architecture; exact current SDK signatures, commercial terms and availability require implementation-time verification. The existing repository review was static and targeted, not a complete audit. The file names, storage contracts, limits, UI catalog and delivery milestones above are proposed implementation decisions to make the product concrete, not requirements separately confirmed by the user.

**Note 2026-11-27 (T004, T005).** This note corrects the sentence `No new integrations have been executed or benchmarked for this specification` in the paragraph above. On 2026-11-27, the Pre-Milestone-1 round benchmarked the hosted research model and the hosted decision model (T004). On the same day, the round ran the coordinator prototype on Absurd (T005). The report of T004 is `eval/reports/pre-m1-provider-throughput.md`. The results of T005 are in `spikes/absurd-coordinator/README.md`. The dated notes in section 5.1, section 7.1 and section 12.2 give the results.

## 17. Reference projects

- [Durable Researcher baseline](https://github.com/nibzard/durable-researcher)
- [Earendil Absurd](https://github.com/earendil-works/absurd)
- [Cerebras inference documentation](https://inference-docs.cerebras.ai/)
- [Parallel documentation](https://docs.parallel.ai/)
- [Exa documentation](https://docs.exa.ai/)
- [Vercel json-render](https://github.com/vercel-labs/json-render)
- [Vercel AI SDK](https://ai-sdk.dev/)
- [AI Elements](https://elements.ai-sdk.dev/)
- [shadcn/ui](https://ui.shadcn.com/)
- [ResearchRubrics](https://github.com/scaleapi/researchrubrics)
- [DRACO benchmark](https://huggingface.co/datasets/perplexity-ai/draco)

---

**In one sentence:** Absurd durably coordinates parallel web research; the decision provider judges, the research model investigates, json-render makes the speed visible, and the selected writer delivers the final evidence-backed report.
