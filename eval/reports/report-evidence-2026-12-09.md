# The evidence that a report uses

The measurements ran from 14:22 UTC (Coordinated Universal Time) on 2026-12-08 to 07:07 UTC on
2026-12-09. The sample has five batches of the benchmark and three runs that a person started from
the web client. Each batch ran the 12 tasks of the development set in Fast mode: 8 tasks of DRACO
and 4 tasks of ResearchRubrics. The judge was `jev-1.14` for the five batches. The records are in
`eval/reports/data/report-evidence-2026-12-09.json`.

The work started with one Fast run of a broad question (`run_fa3a292d`). The run had 54 findings,
and its page stated the count `3`. The banner of the page stated a cause that was not true.
`learnings.md` states the lessons of the changes that followed, in the sections of 2026-12-08 and
2026-12-09. This report keeps the numbers of the measurements with their conditions, so that a later
comparison can read them.

## Reading of the results

### Summary

- **One report of three cited a page that holds the answers of the task.** Before the change, 8 or 9
  of the 12 runs of a batch captured one of these pages, and 14 of the 44 reports of the four
  batches cited one. The search now refuses these links (`SEARCH_REFUSED_LINK_PATTERNS`). Under the
  refusal, 0 of 1,521 captures and 0 of 12 reports have one.
- **The refusal changed no score.** The clean batch scored 0.6306 on DRACO and 0.4323 on
  ResearchRubrics, against 0.6143 and 0.3954 for the same values eight hours before. The changes are
  +0.0163 and +0.0369. The section of the quality of the citations rose the most: 0.4448 to 0.5854.
- **A larger context of the writer and more claims by one extraction gave no better report.** Arm B
  (25,000 tokens and 15 claims) against arm A (15,000 tokens and 10 claims): DRACO −0.0045,
  ResearchRubrics +0.0474. The known research spend rose 22%, from 0.1463 USD to 0.1778 USD for one
  run. 39 of 103 calls of extraction in arm B stopped at the limit of 1,536 completion tokens,
  against 3 of 70 in arm A.
- **One pair of batches cannot see a change of the size of its noise.** Two batches with the same
  values (after and arm A) differ by +0.0192 on DRACO and −0.0055 on ResearchRubrics. The standard
  error of the mean change is 0.0326 on DRACO with 8 tasks, and 0.0407 on ResearchRubrics with 4
  tasks.
- **A report uses a part of the evidence of its run.** A run of Fast keeps about 96 sources in its
  dossier and states about 520 findings. The context of the writer holds 70% to 80% of the findings
  at 15,000 tokens. The report cites 24 pages.
- **The limit of tokens a minute of the provider stopped the writer, not the research.** The
  provider refused 31 calls in 6 of 73 runs. Each refusal has the code `rate_limited` and the
  message "Tokens per minute limit exceeded". A Deep run with 24 branch places got two times the
  evidence of a Deep run with 8 places, and its writer was refused. The run ended with a report that
  the fallback built.
- **The checks refuse 19% of the statements that they judge, and most refusals come from one
  source.** Of 599 statements, 115 are not supported. The research model judged 165 statements and
  refused 90 of them. The decision provider judged 434 statements and refused 25. A statement with a
  ranking word ("best", "strongest") is not supported in 49% of the cases, against 17% for the other
  statements.
- **The main finding of a required question frequently does not answer the question.** The screening
  of the answer verdicts found this in 36 of 52 verdicts of the 24 runs of the two arms. The section
  "Caveats" of the clean batch states it in 25 lines, in 9 of 12 reports.
- **Spend.** 9.304940 USD is known and 0.855242 USD is not known. The five batches cost 8.338476 USD
  for the research and 0.430461 USD for the grading. The three live runs cost 0.536003 USD.

### What each part answers

**Does the benchmark measure research or reading?** The search found the reports that other agents
wrote for the same tasks. See "The pages that hold the answers of the tasks".

**Does the report get better when its writer reads more?** One pair of batches says no. See "The
budget of the context of the writer and the limit of the extraction".

**How much does a Deep run gain from more branch places?** It gains evidence and loses its
synthesis. See "The three live runs" and "The limit of tokens a minute of the provider".

**Why do the checks refuse a statement?** The words of the statement predict the refusal. See "The
checks of the statements".

**What does a reader learn from the section "Caveats"?** Before the change, a line stated an
internal term. See "The lines of the section Caveats".

## The five batches

| Name | Batch | Build | Start (UTC) | Context of the writer, claims by one extraction | Pause between two tasks | Reports | Research spend in USD, known and not known | Grading in USD | Median latency | DRACO normalized | ResearchRubrics weighted compliance |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| baseline | `20261208T142217Z-2363` | `ffa9489` | 12-08 14:22 | 15,000 and 10, not sealed | none | 8 of 12 | 0.954222 and 0.536334 | 0.062695 | 14.79 s | 0.4378 | not graded |
| after | `20261208T175601Z-03a9` | `acd884f` | 12-08 17:56 | 15,000 and 10 | 65 s | 12 | 1.700472 and 0.075543 | 0.092906 | 16.28 s | 0.5951 | 0.4009 |
| arm A | `20261208T223058Z-e949` | `7067d64` | 12-08 22:30 | 15,000 and 10 | 65 s | 12 | 1.755159 and 0.025363 | 0.091579 | 14.80 s | 0.6143 | 0.3954 |
| arm B | `20261208T224703Z-d709` | `7067d64` | 12-08 22:47 | 25,000 and 15 | 65 s | 12 | 2.134080 and 0.101586 | 0.092897 | 14.83 s | 0.6098 | 0.4428 |
| clean | `20261209T065217Z-473c` | `99d6494` | 12-09 06:52 | 15,000 and 10 | 65 s | 12 | 1.794543 and 0.038505 | 0.090384 | 15.79 s | 0.6306 | 0.4323 |

The directories are `eval/out/bench/baseline-fast-ffa9489`, `after-fast-acd884f`,
`ab-a-7067d64-ctx15000-claims10`, `ab-b-7067d64-ctx25000-claims15` and `clean-c-99d6494-block`. The
directory `eval/out/` is not in the repository.

- The score of DRACO is the mean of the normalized score of its 8 reports. The pass rate is the mean
  of the share of criteria that each report meets. The 8 reports have 327 criteria.
- The score of ResearchRubrics is the mean of the weighted compliance of its 4 reports. The 4
  reports have 109 criteria.
- The baseline and the batch after ran on the live stack. The two arms and the clean batch ran on a
  private stack: a second API (application programming interface) on port 3101 and a second
  database, `deep_sprinter_ab`. The arms set `RESEARCH_FAST_WRITER_CONTEXT_TOKENS` and
  `RESEARCH_FAST_EXTRACTION_CLAIMS` in the environment of the API. The clean batch set
  `SEARCH_REFUSED_LINK_PATTERNS` in the environment of the worker.
- Each batch had a limit of 2.50 USD. `bench` runs one run at a time and waits 65 s between two
  tasks, so that the provider does not refuse the calls. The baseline had no wait.
- The builds differ in more than the measured values. `acd884f` has 10 commits more than `ffa9489`.
  `7067d64` has 13 commits more than `acd884f`. `99d6494` has 2 commits more than `7067d64`: the
  wording of the lines of the research in "Caveats" (`dc3b43d`) and the refused links (`99d6494`).

### The states of the runs

| Name | completed | partial | failed | Stop reason of the 12 runs |
| --- | --- | --- | --- | --- |
| baseline | 1 | 7 | 4 | 7 `deadline`, 5 `sufficient` |
| after | 5 | 7 | 0 | 11 `deadline`, 1 `sufficient` |
| arm A | 6 | 6 | 0 | 12 `deadline` |
| arm B | 5 | 7 | 0 | 11 `deadline`, 1 `low_expected_value` |
| clean | 5 | 7 | 0 | 9 `deadline`, 3 `sufficient` |

- **The baseline lost 4 runs because the provider refused the writer.** The baseline ran 12 runs one
  after the other with no wait. Its last 4 runs got 29 refusals: `analyze` 14, `synthesize` 12 and
  `extract_claims` 3. The three attempts of `research.synthesize` got a refusal in about 0.6 s in
  each run. The build `ffa9489` had no report of the fallback, so each run ended as `failed` at 9 to
  10 s. The 4 tasks of ResearchRubrics are these runs, so the baseline has no score on
  ResearchRubrics.
- **A Fast run stops at the deadline of its window of evidence.** 50 of the 60 runs have the stop
  reason `deadline`. The window of a Fast run is 8 s.

### The sections of DRACO

| Section | baseline | after | arm A | arm B | clean |
| --- | --- | --- | --- | --- | --- |
| breadth and depth of the analysis | 0.3633 | 0.5224 | 0.5621 | 0.4553 | 0.5804 |
| quality of the citations | 0.3457 | 0.4601 | 0.4448 | 0.4946 | 0.5854 |
| factual accuracy | 0.4280 | 0.5429 | 0.6004 | 0.5850 | 0.6057 |
| quality of the presentation | 0.5792 | 0.6771 | 0.7708 | 0.7083 | 0.7083 |
| pass rate | 0.5080 | 0.6312 | 0.6600 | 0.6436 | 0.6717 |

## The scores by task

DRACO, normalized score:

| Task | Row | Criteria | baseline | after | arm A | arm B | clean |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `0c2c668a…` | 0 | 53 | 0.4564 | 0.4190 | 0.5237 | 0.3815 | 0.6234 |
| `a78eed67…` | 1 | 38 | 0.4563 | 0.5275 | 0.5340 | 0.5146 | 0.6214 |
| `f6de7687…` | 2 | 45 | 0.3868 | 0.7405 | 0.6997 | 0.6794 | 0.6641 |
| `f0bed5aa…` | 3 | 49 | 0.5591 | 0.5443 | 0.7512 | 0.6527 | 0.7660 |
| `e1f2c310…` | 4 | 23 | 0.2743 | 0.5752 | 0.5044 | 0.5929 | 0.4159 |
| `c66a5c80…` | 16 | 33 | 0.7549 | 0.8577 | 0.8577 | 0.9289 | 0.8182 |
| `aca95495…` | 17 | 42 | 0.2591 | 0.4039 | 0.3928 | 0.4596 | 0.4039 |
| `3b5505fb…` | 38 | 44 | 0.3554 | 0.6928 | 0.6506 | 0.6687 | 0.7319 |

ResearchRubrics, weighted compliance:

| Task | Row | Criteria | after | arm A | arm B | clean |
| --- | --- | --- | --- | --- | --- | --- |
| `6847465956a0f6376a6054d0` | 3 | 34 | 0.2101 | 0.2605 | 0.1176 | 0.2521 |
| `6847465956a0f6376a60542a` | 4 | 27 | 0.2135 | 0.2247 | 0.3034 | 0.3258 |
| `6847465956a0f6376a6053bb` | 14 | 24 | 0.5052 | 0.5464 | 0.5876 | 0.4639 |
| `684397d188c1deceb49af31a` | 30 | 24 | 0.6750 | 0.5500 | 0.7625 | 0.6875 |

The change of one task between two batches is large. From arm A to arm B, the task `0c2c668a…` lost
0.1422 and the task `c66a5c80…` gained 0.0712. From arm A to the clean batch, the task `e1f2c310…`
lost 0.0885 and the task `0c2c668a…` gained 0.0997.

## The noise of the measurement

The batches after and arm A have the same values: 15,000 tokens and 10 claims. The builds differ
(`acd884f` and `7067d64`), so the pair is a reference and not a pure repetition.

| Comparison | DRACO | Wins, losses, ties | ResearchRubrics | Wins, losses, ties |
| --- | --- | --- | --- | --- |
| baseline to after | +0.1573 | 6, 2, 0 | no score on the baseline | — |
| after to arm A | +0.0192 | 3, 4, 1 | −0.0055 | 3, 1, 0 |
| arm A to arm B | −0.0045 | 4, 4, 0 | +0.0474 | 3, 1, 0 |
| arm A to clean | +0.0163 | 5, 3, 0 | +0.0369 | 2, 2, 0 |
| after to clean | +0.0355 | 4, 3, 1 | +0.0314 | 3, 1, 0 |

- The changes of the 8 tasks of DRACO from after to arm A are +0.1047, +0.0065, −0.0407, +0.2069,
  −0.0708, 0, −0.0111 and −0.0422. The mean is +0.0192 and the standard deviation is 0.0922. The
  standard error of the mean is 0.0922 / √8 = 0.0326.
- The changes of the 4 tasks of ResearchRubrics are +0.0504, +0.0112, +0.0412 and −0.1250. The
  standard error of the mean is 0.0407.
- A change of the two arms (+0.0474 on 4 tasks) and a change of the clean batch (+0.0369) are inside
  this noise. The comparison baseline to after (+0.1573 on 8 tasks, 6 wins and 2 losses) is outside
  it, but the baseline has 4 runs without a report and a different condition of rate limits.
- The estimate comes from one pair of batches. A rule of the sample size needs more pairs.

## The budget of the context of the writer and the limit of the extraction

The analysis reads the dossier of each run with `writerContextOf` of
`src/providers/writing/context.ts`. It makes no call.

| Name | Budget of the context, tokens | Claims | Findings | Sources in the dossier | Findings in the context | Left out | Runs that leave out a finding | Pages cited | Mean words | Statements judged | Hedged or removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| baseline | not sealed | 408 | 374 | 1,251 | — | — | — | 120 | 1,306 | 86 | 13 |
| after | 15,000 | 524 | 516 | 1,188 | 414 (80%) | 102 | 8 | 307 | 2,138 | 132 | 29 |
| arm A | 15,000 | 534 | 520 | 1,139 | 409 (79%) | 111 | 11 | 283 | 2,181 | 98 | 13 |
| arm B | 25,000 | 600 | 593 | 1,163 | 540 (91%) | 53 | 5 | 297 | 2,167 | 85 | 16 |
| clean | 15,000 | 583 | 574 | 1,145 | 399 (70%) | 175 | 12 | 284 | 2,127 | 113 | 22 |

A finding is a claim that has support and a citation. The baseline build sealed no tuning values in
its runs, so the context of its writer is not known. The reports of the baseline are 8. "Hedged or
removed" counts the statements of the first draft that the first pass did not support.

- **The context leaves out a fifth of the findings at 15,000 tokens in two batches, and three tenths
  in the clean batch.** The share changes from one batch to the other (79%, 80% and 70% in the
  context), because the count of findings changes (520, 516 and 574).
- **Arm B kept 91% of the findings and the reports did not get better.** The reports of arm B cite
  297 pages against 283 for arm A: 25 pages for one report against 24.
- **The report cites one source of the dossier in four.** The ratio of the cited pages to the
  sources in the dossier is 0.25 to 0.26 in the four batches. The writer reads 33 to 45 findings, so
  the limit is above the context: the writer selects.
- **15 claims by one extraction do not fit the limit of 1,536 completion tokens.** The reasoning
  tokens are completion tokens. In arm B, 39 of 103 calls stopped at the limit. Arm A had 3 of 70
  and the clean batch 5 of 75. A call that stops at the limit costs its tokens and gives no claim.

## The pages that hold the answers of the tasks

The tasks of the two benchmarks are public. Other agents wrote reports for the same tasks, and the
search finds these reports. A capture is a row of the table `source_snapshots`: the run got the page
one time.

| Repository of the pages | Distinct pages in the two databases | Kind of page |
| --- | --- | --- |
| `sabharwalrishabh/Multi-Turn-Evaluation-of-DRAs` | 24 | The reports of the ablations of the paper of DRACO, on `github.com` |
| `steel-dev/atlas` | 13 | `evals/reports/<model>/<task>.md`: 11 pages on `github.com` and 2 on `raw.githubusercontent.com` |
| `datasets/MO-AXO/researchrubrics` | 1 | The viewer of the dataset on `huggingface.co` |
| `odere-pro/software-design-atlas` | 1 | A document of a design on `github.com` |

| Name | Captures of these pages | Distinct pages | Runs that captured one | Reports that cite one | Links in the reports |
| --- | --- | --- | --- | --- | --- |
| baseline | 99 | 35 | 9 of 12 | 2 of 8 | 3 |
| after | 54 | 26 | 8 of 12 | 3 of 12 | 9 |
| arm A | 66 | 27 | 9 of 12 | 5 of 12 | 15 |
| arm B | 47 | 23 | 8 of 12 | 4 of 12 | 9 |
| clean | 0 | 0 | 0 of 12 | 0 of 12 | 0 |

The report of the task `6847465956a0f6376a60542a` in arm A cites the page of
`odere-pro/software-design-atlas` as its source `S94`.

- **The refusal is a setting of the deployment.** `SEARCH_REFUSED_LINK_PATTERNS` is a JSON
  (JavaScript Object Notation) array of regular expressions in the environment of the worker. A
  result of the search whose link matches one of them gives no source. The worker of the clean batch
  started with the five patterns that the README states.
- **The harness counts the links that pass.** `summary.json` of a batch states `leaked_links`, and
  the summary prints "Leaked pages: N of M reports cite a page that holds an answer to its task".
  The clean batch states 0 of 12.
- **A check in the database agrees.** The 12 runs of the clean batch have 1,521 captures in
  `source_snapshots`, and 0 match the five patterns.
- **The scores under the refusal are equal or higher.** The quality of the citations rose from
  0.4448 to 0.5854. One batch cannot prove that the answer pages gave no advantage. It shows that
  the score of arm A did not depend on them.

## The three live runs

| | Fast `run_fa3a292d` | Deep, 8 places, `run_81a3671d` | Deep, 24 places, `run_a63fea54` |
| --- | --- | --- | --- |
| Start (UTC) | 12-08 20:54 | 12-08 22:26 | 12-09 05:54 |
| Time of the run | 15.1 s | 23.6 s | 22.7 s |
| Status and stop reason | partial, `deadline` | partial, `sufficient` | partial, `deadline` |
| Research, synthesis, verification | 8.0 s, 2.2 s, 4.8 s | 12.9 s, 4.0 s, 6.7 s | 19.9 s, 1.0 s, 1.8 s |
| Pages | 137 | 84 | 167 |
| Claims, and supported | 54 and 54 | 73 and 70 | 141 and 135 |
| Required questions covered | 5 of 5 | 6 of 6 | 5 of 6, one partial |
| Searches | 16 | 9 | 19 |
| Calls of `analyze`, extraction, plan, writer | 8, 6, 1, 2 | 22, 9, 1, 2 | 30, 21, 1, 1 |
| Tokens of the research calls, input and output | 66,215 and 15,373 | 57,425 and 26,089 | 119,524 and 46,392 |
| Report | writer, 2,358 words | writer, 4,823 words | fallback, 8,796 words |
| Pages cited | 37 | 48 | 111 |
| Statements judged, and not supported | 10 and 2 | 16 and 3 | 135 and 53 |
| Spend in USD, known and not known | 0.148633 and 0.004996 | 0.167636 and 0 | 0.219734 and 0.072915 |

The research calls are the calls `analyze`, `extract_claims` and `plan`. The two Deep runs used the
same question. The worker of the second run had `WORKER_BRANCH_CONCURRENCY=24`.

- **The Fast run left 16 of its 54 findings out of the context of its writer.** The budget of the
  context was 15,000 tokens. Its report cited 37 pages.
- **The two Deep runs have two times the evidence and not two times the report.** From 8 to 24
  places, the pages went from 84 to 167, the claims from 73 to 141 and the searches from 9 to 19.
  The research took 19.9 s of the 20 s of its window.
- **The writer of the second run was refused.** The provider answered 429 with `retryAfterMs` of
  60,000. The window of the synthesis of Deep is 40 s, so the call could not wait. The fallback
  built the report from the claims.
- **The pass of the checks sends at most 8 statements to the research model.** `MAX_ESCALATIONS` is
  8 in `src/worker/report-verification.ts`. The decision provider was certain of 77 statements of
  the fallback report. It was not certain of 58 statements: 8 went to the research model, and 50
  stayed `unsettled`.
- **The default stays at 8 places.** A Deep run with 24 places gives more evidence and loses the
  synthesis that the reader sees.

## The limit of tokens a minute of the provider

The two databases hold 1,406 calls of the research model `qwen-3.8-27b`. 31 ended with the code
`rate_limited`. The message is "The provider answered 429 Too Many Requests: Tokens per minute limit
exceeded - too many tokens processed." `retryAfterMs` is 59,000 to 60,000.

| Where | Runs with a refusal | Refused calls | Condition |
| --- | --- | --- | --- |
| Baseline batch | 4 | 29 | 12 runs one after the other, no wait |
| Arm B | 1 | 1 | The second call of the writer of the run `dc701a4b`. The report is the draft of the first call |
| Deep run with 24 places | 1 | 1 | The call of the writer of the run `a63fea54` |

- **The refusals came when the demand stayed high.** The baseline batch reached 274,483 tokens in 60
  s at 14:23, and the calls passed. The first refusal came at 14:24:40. The calls of the minute
  before a refusal held 128,849 to 191,031 tokens, and calls passed with up to 273,434 tokens in the
  minute before. The stored calls do not show the account of the provider, so the measurement gives
  no number for the limit. The report of 2026-11-27 (`pre-m1-provider-throughput.md`) states that
  the response headers report 150,000 tokens a minute.
- **One run can reach the limit.** The Deep run with 24 places sent 165,916 tokens in its best
  minute with 53 calls. The run `dc701a4b` sent 180,893 tokens with 24 calls. The run `159666f1`
  sent 204,328 tokens and its two calls of the writer passed.
- **A wait of 65 s between two Fast runs keeps a batch under the limit.** The four batches with the
  wait had 48 runs and 1 refused call.
- **The build has no limit of the tokens a minute.** `spec.md` §7.2 asks to reserve the tokens for
  the writer before the research gets its admission, and §4.6 asks to reserve resources for the
  synthesis. The run reserves the spend, and not the tokens in the minute of the provider. A limiter
  that keeps the tokens of the writer free is the change that makes more branch places useful in
  Deep.

## The checks of the statements

The sample is the first draft of 36 runs of the private database and of 31 stored runs of the live
database: 599 statements that the checks judge, and 115 that they do not support (19%).

| Feature of the statement | Statements with the feature, and not supported | Statements without the feature, and not supported |
| --- | --- | --- |
| a ranking word | 39, and 19 (49%) | 560, and 96 (17%) |
| a year | 118, and 37 (31%) | 481, and 78 (16%) |
| a percentage | 87, and 23 (26%) | 512, and 92 (18%) |
| a number | 360, and 85 (24%) | 239, and 30 (13%) |
| a word of a generalization | 86, and 18 (21%) | 513, and 97 (19%) |
| a word of a comparison | 57, and 10 (18%) | 542, and 105 (19%) |
| an amount of money | 65, and 10 (15%) | 534, and 105 (20%) |

| Kind of statement and judge | Statements | Not supported |
| --- | --- | --- |
| single statement, decision provider | 340 | 25 (7%) |
| single statement, research model | 90 | 54 (60%) |
| synthesis statement, decision provider | 94 | 0 |
| synthesis statement, research model | 75 | 36 (48%) |

A single statement cites one source. A synthesis statement cites two sources or more. The research
model reads a statement when the decision provider is not certain.

- **78% of the refusals come from the escalation to the research model.** The model reads 28% of the
  statements and refuses more than half of them.
- **Two features predict a refusal.** A ranking word and a year make about 30 of the 115 refusals
  more than the rate of the other statements predicts.
- **The prompt of the writer did not change.** The two features can move the rate of the refusals by
  about 5 points at the most. The standard error of one batch of 98 statements is 4 points. One pair
  of batches cannot see the change.
- **A sentence that starts with "Recommendation:" is not judged.** The reports of the five batches
  have 9 to 16 such sentences. A verdict that the writer states as a fact ("X is the best…") is
  judged, and the checks refuse half of the statements with a ranking word. A rule that makes the
  writer mark each verdict is the candidate for a measured change. The risk is that a statement of
  fact hides in a sentence of recommendation.

## The lines of the section Caveats

Each report has a section with the exact heading "Caveats". `caveatsFromDossier` in
`src/research/reports/fallback.ts` makes its lines of the research, and
`src/research/reports/artifact.ts` makes its lines of the checks. The build `99d6494` states each
line of the research in words that a reader understands. The four earlier batches have the earlier
wording.

The writer also writes a section of its own in some reports, with a heading as "Caveats and gaps": 3
of 8 reports in the baseline, and 4 to 7 of 12 in the other batches. A count must read the section
of the exact heading only. A first count of this session read the first heading that starts with
"Caveats", and it gave 26 lines for the clean batch where the section has 50.

| Kind of line | baseline | after | arm A | arm B | clean |
| --- | --- | --- | --- | --- | --- |
| the main finding does not answer its question | 40 | 9 | 24 | 12 | 25 |
| the checks of the claims | 13 | 24 | 15 | 19 | 18 |
| a question that the evidence does not fully answer | 4 | 3 | 3 | 9 | 0 |
| the same question a second time | 4 | 3 | 3 | 9 | 0 |
| a verdict that is not sure, or checks that did not end | 4 | 6 | 4 | 0 | 6 |
| a claim that is contested | 0 | 0 | 3 | 2 | 0 |
| an item whose verdict contradicts a finding | 1 | 0 | 3 | 2 | 0 |
| a line that states that there is no caveat | 0 | 1 | 0 | 0 | 1 |
| all the lines | 66 | 46 | 55 | 53 | 50 |
| reports with a line of the research | 8 of 8 | 9 of 12 | 11 of 12 | 10 of 12 | 10 of 12 |

- **The earlier wording stated an internal term.** "The research left this item unresolved: A
  pivotal claim does not address its required question: …". The reader could not know what a pivotal
  claim is. The line is now: "The main finding of this required question does not answer it:
  "<question>". The finding is: "<finding>"." The item of the dossier has `questionId` and
  `claimIds`, so that the line can name the finding.
- **Each fact has one line.** An item of a question without a full answer that names no finding
  states the line of the coverage. The earlier wording stated the same question in two lines: 19
  lines in the four earlier batches (4, 3, 3 and 9). The clean batch has 0 such line. An item whose
  claims are all contested states the line of that claim. The clean batch has no contested claim, so
  the second rule has its proof in the tests only.
- **The example of the report `draco/a78eed67…` of arm A.** The stored dossier has 7 items of the
  research and one question without a full answer. The new wording gives 6 lines: one of the
  coverage, three of the main finding and two of a contested claim.
- **The count of the lines is a measurement of the research.** The line "the main finding does not
  answer its question" is in 9 of 12 reports of the clean batch, and in 4 to 10 of 12 in the other
  batches after the baseline. The screening of the answer verdicts of the two arms found the
  relevance `no` in 36 of 52 verdicts, and 14 of the 36 were not certain. The plan gives a required
  question to a claim that answers a part of it.
- **Two quoted statements of 52 are not readable as a statement.** The lines of the checks quote the
  statement that they hedged or that no one judged. `extractStatements` in
  `src/research/reports/claims.ts` starts a statement after a cited parenthetical, and the statement
  keeps the bracket that closes the parenthetical: `"), and coolant strategy (cryogenic turning can
  reduce costs by up to 27%"` (clean batch). A full stop after `vs.` before a number also ends a
  statement: `"19)"` (arm B). The checks read these statements, but the reader of the section
  cannot. This is an open item.

## The cost by operation

Known charges for the 12 runs of each batch, in USD. The number of calls is in parentheses.

| Operation | baseline | after | arm A | arm B | clean |
| --- | --- | --- | --- | --- | --- |
| `extract_claims` | 0.2521 (70) | 0.7203 (70) | 0.7600 (70) | 1.1531 (102) | 0.7806 (75) |
| `synthesize` | 0.2553 (26) | 0.4101 (23) | 0.3808 (21) | 0.4030 (19) | 0.3744 (20) |
| `analyze` | 0.1872 (107) | 0.2571 (126) | 0.2821 (116) | 0.2512 (93) | 0.3122 (129) |
| `search` | 0.1810 (180) | 0.1550 (155) | 0.1570 (157) | 0.1600 (160) | 0.1630 (163) |
| `judge`, the decision provider | 0.0329 (395) | 0.0914 (388) | 0.1072 (415) | 0.1008 (399) | 0.0986 (414) |
| `plan` | 0.0454 (14) | 0.0662 (15) | 0.0677 (15) | 0.0656 (15) | 0.0653 (15) |
| known research spend | 0.9542 | 1.7005 | 1.7552 | 2.1341 | 1.7945 |
| known spend for one run | 0.0795 | 0.1417 | 0.1463 | 0.1778 | 0.1495 |

The data file states the calls with an uncertain charge for each operation.

- **The extraction is 43% of the known spend of the clean batch.** The writer is 21% and the
  analysis 17%.
- **The plan stopped at its completion limit in 3 runs of each batch after the baseline.** The limit
  is 2,048 tokens. The plan made 15 calls for 12 runs in each of these batches, and 14 in the
  baseline.
- **The baseline is cheaper because its runs did less.** The build `ffa9489` lost the passages of
  most sources.

### The calls of the decision provider that timed out

| Name | Calls | Calls that failed | Runs with a failed call |
| --- | --- | --- | --- |
| baseline | 409 | 1 | 1 |
| after | 400 | 3 | 3 |
| arm A | 427 | 5 | 5 |
| arm B | 416 | 5 | 5 |
| clean | 426 | 2 | 2 |

Each failed call ended with the code `timeout`. The logs of the two arms and of the clean batch show
the operations: `judgeClaims` 5 times, `judgeDuplicate` 4 times and `screenAnswer` 3 times. A
timeout of `judgeClaims` leaves 33 to 50 claims without a judgment in that run. The two arms had the
same count of timeouts, so the comparison of the arms is balanced. The timeouts are a source of
variance in the other comparisons.

## Limits of the measurement

- **One run of each task in each batch.** In the pair with the same values, the change of the score
  of one task is up to 0.2069. In the comparison of the baseline with the batch after, it is up to
  0.3537.
- **12 tasks.** The development set has 8 tasks of DRACO and 4 tasks of ResearchRubrics. The
  held-out set is not used.
- **The judge does not give the same verdict each time.** The pilot of the judge found the same
  verdict on 98.69% of the criteria in two gradings.
- **The builds differ between the pairs.** The pair after and arm A has the same values and two
  builds.
- **The arms ran in the evening and the clean batch in the morning.** The provider, the search and
  the pages of the web changed in the eight hours.
- **The baseline has no score on ResearchRubrics**, because 4 runs had no report.
- **The reading of the refusals of the research model is not in the data file.** A reading of 18
  refusals of the research model on 2026-12-08 found 11 correct, 3 a judgment that the source does
  not state, and 4 wrong or doubtful.
- **The three live runs have one question each.** They are examples and not a sample.

## Commands

The commands of a batch, with the names of the clean batch:

```sh
export SEARCH_REFUSED_LINK_PATTERNS='["Multi-Turn-Evaluation-of-DRAs","steel-dev/atlas","odere-pro/software-design-atlas","datasets/MO-AXO/researchrubrics","/evals/reports/"]'
python3 -B -m eval.harness bench --api http://127.0.0.1:3101 --retrieval "Parallel search" \
  --condition runs_at_a_time=1 --condition refused_link_patterns=5 --pause-s 65 \
  --output eval/out/bench/clean-c-99d6494-block --judge jev-1.14 --pilot --concurrency 1 --budget-usd 2.50
python3 -B -m eval.harness score --batch eval/out/bench/clean-c-99d6494-block \
  --output eval/out/bench/clean-c-99d6494-block/scores.json
python3 -B -m eval.harness report \
  --baseline eval/out/bench/ab-a-7067d64-ctx15000-claims10/scores.json \
  --candidate eval/out/bench/clean-c-99d6494-block/scores.json --output /tmp/arm-a-to-clean.json
```

- The arm B used `--condition writer_context_tokens=25000 --condition extraction_claims=15`, and its
  API read `RESEARCH_FAST_WRITER_CONTEXT_TOKENS=25000` and `RESEARCH_FAST_EXTRACTION_CLAIMS=15`.
- `bench` ends with the status 1 when a task is partial. The scores of the reports that it has are
  complete.
- `bun run ops:inspect-run <run id> --full` exports the records of one live run.
