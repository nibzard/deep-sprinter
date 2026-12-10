# The calibration of the Perplexity deciders

This directory holds the labeled decisions of the research runs, the rule that selects a cutoff for each decision
type, and the answers of `pplx-decider-v1.2`. `MEASURED_PERPLEXITY_CALIBRATION` in
`src/providers/perplexity/contract.ts` holds the cutoffs that the rule selects. A test of
`tests/calibration.perplexity.test.ts` keeps that constant equal to the output of the rule on the stored answers.

**The calibration is not complete.** The first pass holds an answer for 572 of the 1,439 items. 746 confirmed items
reach the provider and have no answer. The citations have no cutoff, and five decision types have no answer. Do not
select the adapter `perplexity` for a live run until a replay of the set holds an answer for each item and the rule
selects a cutoff for the citations. Without that cutoff, the adapter makes each screening of a citation uncertain, so
the research model reads each material statement of a report, and one pass sends at most eight statements to it.

## The files

| File | Content |
|---|---|
| `labels.json` | The set. An item is one decision with the text that the hands read and the labels of the two hands. The file holds no answer of a model. It is not in the repository (see below). |
| `set.ts` | The form of an item, of a file of labels, of a file of answers and of the blocks of dependence, and the readers. |
| `dependence-blocks.json` | For each pair of `source_dependence`, the sources of the answer of the search that found the pair. One request of dependence holds these sources. It is not in the repository. |
| `calibrate.ts` | The rule. It selects the cutoff of each decision type and prints the table of each type. |
| `replay.ts` | The replay of the set to one model through the API, in the requests of the worker. |
| `answers/<model>.pass-<n>.json` | The answers of one pass of one model, by the id of the item. |
| `<model>.json` | The calibration: the cutoffs that the rule selected. |

**`labels.json` and `dependence-blocks.json` are not in the repository.** They hold the questions, the claims and the
passages of the live runs, and the repository is public. They are on the machine that made the set, and `.gitignore`
names them. On a machine without them, the tests that read the set do not run, and the replay and the calibrator stop
with a message that names the file. The other files are in the repository: a file of answers holds the id of an item and
the answer of a model, and no text.

## The set

The text of each item comes from 74 runs that the two local databases stored from 2026-12-02 to 2026-12-09: 37 runs
in the Fast mode and 2 in the Deep mode of the live database, and 35 runs of the batches of the benchmark of
2026-12-08, each in the Fast mode.

| Decision type | Items | Confirmed | Where the text comes from |
|---|---|---|---|
| `citation_entailment` | 279 | 271 | A statement of a draft of a report and the passage that it cites. 141 are natural statements: 79 are a synthesis and 62 use one source. 138 are copies of a statement with one change (see below). |
| `claim_relation` | 69 | 68 | A claim of a dossier and one of its passages. |
| `duplicate_finding` | 220 | 211 | Two statements of the claims of a run: 42 pairs that a merge proposed, 32 pairs that a rule in code left open, and 146 copies (see below). |
| `source_relevance` | 160 | 149 | A source of a search and the question of its run. A uniform random sample of the recorded judgments of 12 runs. |
| `primary_source_likelihood` | 160 | 147 | The same 160 sources. |
| `source_dependence` | 112 | 107 | Two sources that one answer of a search found: 60 random pairs, 25 of one site, 15 with a similar text and 12 that the worker put in one group. |
| `gap_importance` | 70 | 65 | A gap of a run with the claims that cover it: 29 gaps with no claim, 30 with other claims and 11 open at the end. |
| `expected_novelty` | 70 | 70 | The same 70 gaps. |
| `answer_relevance` | 122 | 110 | A pivotal claim of a required question, with its evidence. |
| `answer_correctness` | 177 | 173 | The same 122 claims and 55 copies of a claim with one changed number (40) or unit (15). |

A confirmed item is an item whose two hands give one answer (see "The hands").

The copies are the constructed items. A copy is another item with one change in its text: a statement with one changed
number, name, direction, negation, qualifier or date; a paraphrase of a statement; a pair of statements with one
changed number; a claim with one changed number or unit. Two more blind hands read each copy, and the set keeps a
copy only when they agree. The `group` of a copy starts with `perturbed`. A copy keeps the id of its source in
`source` when the source has an id.

The hands made 141 copies of the citations, and gave 30 natural statements to the two hands as controls. The two hands
agree on 169 of the 171:

- 138 copies are `not_entailed`, and they are in the set: 43 with one changed number, 27 with the opposite
  direction, 23 with another entity, 25 with the opposite negation, 11 with another qualifier, 5 with another date,
  one with another unit and 3 with an added part.
- Two copies of the direction (`s182`, `s277`) are `entailed`: the change did not make the statement false. They are
  not in the set.
- The two hands disagree on one copy of a date (`s198`). It is not in the set.
- 29 of the 30 controls are confirmed again. On `s114`, the two hands gave `entailed` and `minor`, and one of the two
  readers gave `not_entailed`. It is a synthesis with an interpretation, and the control shows that a third reader
  can read it differently.

The sample is not a random sample of the decisions of a run. It holds more of the decisions where Jev and a decider
disagree, or where one of them is not certain, because a cutoff makes a difference there:

- Citations: 30 items are in the stratum D, where Jev and two deciders are certain and agree. 88 are in B, where a
  decider is certain and Jev is not. 13 are in A, where Jev and a decider are certain on different sides. 10 are in C,
  where Jev is certain and a decider is not. The threshold of the strata is 0.70.
- Relations: 26 pairs are in R1, where Jev stored `supports` and two deciders say `insufficient`. 14 are in R4, where
  Jev stored `insufficient` and a decider says `supports`. 8 are in R2, where Jev stored `supports` and one decider
  differs. 8 are in R3, where all say `supports`. 8 are in R5, where all say `insufficient`. 5 are in R6, the rest.
- The other types are random samples of the stored decisions.

For this reason, the rates of this set are not the rates of a live run.

## The requests of the worker

A cutoff is valid in the shape of the request that the worker sends. The worker makes about 34 requests to the
decision provider in one run. The table states the shape of the 2,398 requests of Jev that the two databases store
for 71 runs. The tokens are the count of the provider.

| Kind of request | Requests | Questions in one request: p50 / p95 / max | Input tokens: p50 / p95 / max |
|---|---|---|---|
| Dependence of two sources | 847 | 45 / 45 / 45 | 7,046 / 8,398 / 9,421 |
| Sources of an answer of a search | 940 | 10 / 10 / 10 | 4,454 / 5,876 / 6,931 |
| Relation of a passage to a claim | 143 | 31 / 50 / 50 | 11,968 / 23,096 / 24,630 |
| Citations of a report | 109 | 9 / 19 / 50 | 6,183 / 18,803 / 19,880 |
| Screening of a claim | 215 | 1 / 1 / 1 | 721 / 1,045 / 1,308 |
| Duplicates | 70 | 1 / 1 / 1 | 416 / 467 / 487 |
| Gaps | 3 | 1 / 2 / 2 | 900 / 1,199 / 1,199 |
| Intent | 71 | 3 / 3 / 3 | 693 / 786 / 786 |

- **Dependence.** One request holds the sources of one answer of a search and each pair of them. An answer of 10
  sources gives 45 pairs. `dependence-blocks.json` holds the sources of the answer of each pair of the set.
- **Sources.** One source gives two questions, its relevance and its type. One request holds the readable sources of
  one answer of a search, 50 at the most. The stored requests held 5 sources at the most.
- **Relation of a claim.** One request holds at most 50 pairs of one task of verification.
- **Citations.** One request holds at most 50 statements with the passage of each one, and at most 24,000 estimated
  tokens (`SCREENING_REQUEST_TOKENS`). The statements of one report go together.
- **Duplicates.** One request holds one pair. A rule in code decides a pair before the provider when the normalized
  texts are the same (`duplicate`), or when the pair is not plausible (`distinct`): the two statements share fewer
  than two content words, or their similarity is below 0.5, or they differ in a date, a value, a unit, a negation, an
  entity or a geography.
- **Gaps.** One request holds the open gaps of one task of rating. Each text is cut to 600 code points.
- **Screening of a claim.** One request holds one claim with its evidence.

The replay sends each item in that shape, through the adapter of the build. It sends the largest requests that the
rule of the worker admits:

- Citations: the requests that the rule of the worker makes on the set. A copy does not go in the request of its
  source.
- Relations: chunks of 50 pairs.
- Duplicates: one pair in a request, for the 128 pairs that reach the provider only. The rule in code decides 92
  pairs: the 80 pairs with one changed number, where it decides `distinct` as the hands do, and 12 paraphrases,
  where it decides `distinct` and the hands say `duplicate` (`d76`, `d79`, `d96`, `d100`, `d101`, `d104`, `d106`,
  `d107`, `d112`, `d126`, `d132`, `d136`).
- Dependence: one request for a pair, over the sources of the answer of its search.
- Sources: one question, in chunks of 10 sources (20 questions).
- Gaps: the gaps of one run in one request, with the cut of the worker.
- Screening: one claim in a request.

An item that a rule in code decides gives no row to the calibrator, because the provider never reads it. The
calibrator counts these items apart.

The limit of 24,000 tokens is necessary because the estimate of the adapter is not a count of characters. The adapter
gives one token to three ASCII characters, and two tokens to a digit or to a character of another script. On the 131
passages of the set, the estimate goes from 0.33 to 0.79 tokens for one character (p50 0.37, p90 0.50). With a limit of
100,000 characters of passages, a dry run of the set with a stub found 13 requests of citations that the adapter
refused (2026-12-10). The largest state had about 42,676 tokens, and the adapter admits 32,000. The worker then judged
the statements of each refused request by a rule in code, and most of the statements stayed unsettled. The stored runs
made no request that large. The largest had 19,880 tokens.

## The hands

No human read an item. Each hand is one session of a coding agent, and each session read a file with the text of the
items and no answer of a model. The first hand labeled each item before the replay. A second hand labeled each item
again, with the criteria and the words of the labels only. The brief of a hand has no rule on the frequency of a
label.

The citations have a third hand, with two words only (`entailed`, `not_entailed`, `unsure`). It is the proof of the
rule for the label `minor`:

- The text of the question accepts a statement with a small lacking part: it asks whether the passage "states or
  directly implies every part of the statement". The first hand gave the label `minor` to 54 of the 141 statements,
  and the second hand to 69. The two hands gave it to the same 48 statements. The hand with two words said `entailed`
  for 41 of these 48, `not_entailed` for 4, and `unsure` for 3.
- The rule counts `minor` with `entailed` for the citations, and with `supports` for the relations. The strict reading
  counts `minor` with `not_entailed`.
- With this rule, two hands agree on 0.93 to 0.96 of the statements where each hand gives an answer. With the strict
  reading, they agree on 0.59 to 0.86.
- The task of the research model uses the same words as the question of the decider. The stored runs keep its judgment
  on 16 of the 141 statements. It said `entailed` on 8 of the 10 that the two hands label `entailed`, `not_entailed` on
  the 3 that the two hands label `minor`, and `entailed` on 2 of the 3 that one hand labels `minor`. The sample is
  small. It shows that the research model reads a statement as not entailed when the two hands see the lack.

The strict reading is a decision of the product. To select it, change `citation_entailment` in `RULES` of
`calibrate.ts` and calibrate again.

An item with two hands is **confirmed** when the two labels give one answer. It is not confirmed when the labels
disagree, or when one hand gives no answer. A rating is confirmed when the two levels are less than 1.5 apart.

## The rule

`calibrate.ts` examines the cutoffs 0.50, 0.51, …, 0.99 and selects the smallest cutoff that meets the four
conditions:

1. At least 20 confirmed items have a certain answer at the cutoff.
2. A type of two answers has at least 10 confirmed items of each answer. A cutoff that tells `yes` from `no` needs
   items of the two answers.
3. The upper limit of Wilson (95 percent, on one side) of the share of the wrong answers is 10 percent or less. The
   count reads the answers at the cutoff and at 0.02 below it. Thus a small set does not pass on a count of zero
   errors: zero errors need 25 answers, one error needs 42, and two errors need 58.
4. No costly error is at the cutoff or at 0.02 below it.

An answer is certain when its strength is at or above the cutoff: the probability of `yes` or of `no` for a binary
judgment, the probability of the label for a choice, and the confidence for a rating. A rating is wrong when it is
1.5 levels or more from the level of either hand.

A costly error is a wrong answer that changes what a report states with no further check. The margin of 0.02 is
there because the answer of the model to one request can differ in the second decimal place.

The rule stops when fewer than 20 answers are certain. A type with no cutoff that meets the conditions has no
threshold, and the build makes each judgment of that type uncertain.

## The result on the answers of the first pass

The first pass is the measurement of 2026-12-09. It sent the statements of one run together (19 at the most), the
relations in chunks of 50 pairs, the sources in requests of up to 16 questions, and one pair of duplicates in a
request.

| Decision type | Cutoff | Certain at the cutoff | Wrong near the cutoff | Costly near the cutoff | Upper limit of the wrong share |
|---|---|---|---|---|---|
| `claim_relation` | 0.89 | 44 of 68 | 1 | 0 | 9.2 % |
| `duplicate_finding` | 0.79 | 25 of 36 | 0 | 0 | 9.4 % |
| `source_relevance` | 0.84 | 108 of 149 | 0 | 0 | 2.4 % |
| `primary_source_likelihood` | 0.85 | 76 of 147 | 1 | 0 | 5.2 % |
| `citation_entailment` | none | 63 at 0.92 | 0 | 0 | — |
| `source_dependence` | none | no answer | | | |
| `gap_importance` | none | no answer | | | |
| `expected_novelty` | none | no answer | | | |
| `answer_relevance` | none | no answer | | | |
| `answer_correctness` | none | no answer | | | |

- **The citations have no cutoff.** The 133 confirmed statements of the first pass hold one item of the answer `no`,
  and the rule needs ten. The 138 copies have labels and no answer. The second pass gives them an answer.
- **The cutoff of the duplicates comes from the 36 confirmed pairs that reached the provider in the first pass.** The
  rule will select it again on the 119 confirmed pairs that reach the provider.
- **The one wrong answer of `claim_relation` at 0.89** is a certain `insufficient` where the hands say `supports`. **The
  one wrong answer of `primary_source_likelihood` near 0.85** is a certain `no` where the hands say `yes`. Each one
  causes a check or the loss of a mark, and no false statement in a report.

The table of the citations on the 133 confirmed statements of the first pass: 64 that the two hands label `entailed`
(clear), 68 that at least one hand labels `minor`, and one `not_entailed`.

| Cutoff | Certain | Wrong | Certain on the 64 clear | Certain on the 68 with `minor` |
|---|---|---|---|---|
| 0.70 | 116 | 5 | 62 | 53 |
| 0.80 | 102 | 3 | 61 | 41 |
| 0.90 | 72 | 2 | 46 | 26 |
| 0.92 | 63 | 0 | 43 | 20 |
| 0.94 | 49 | 0 | 36 | 13 |
| 0.96 | 35 | 0 | 29 | 6 |
| 0.98 | 11 | 0 | 10 | 1 |

Each wrong answer in this table is a certain `no` on a statement that the hands accept. Such an answer sends the
statement to the research model. On the 3 statements that the two hands label `minor`, the stored judgment of the
research model is `not_entailed`, so a part of these wrong answers agrees with the research model. Jev 1.14 at its
cutoff of 0.70 is certain on 47 of the 133 statements, and 16 of its certain answers are wrong in the same way.

The set has one confirmed `not_entailed` statement with an answer. It cannot show whether a certain `yes` is safe. The
copies of the statements are in the set for that question.

The certain answers at the cutoff, by the label of the first hand:

- `claim_relation` at 0.89: `supports` 12 of 20, `insufficient` 32 of 46, `contradicts` 0 of 1, `minor` 0 of 1.
- `duplicate_finding` at 0.79: `duplicate` 11 of 15, `distinct` 14 of 21.
- `source_relevance` at 0.84: `yes` 101 of 134, `no` 7 of 15.
- `primary_source_likelihood` at 0.85: `yes` 62 of 87, `no` 14 of 60.

## What a cutoff changes in a run

The adapter reads the cutoff of the calibration for the model that the response names. A judgment is certain when the
strength of its answer is at or above the cutoff. The other judgments are uncertain, and the code of the worker treats
an uncertain judgment as a judgment that it must check again:

| Decision type | A certain answer | An uncertain answer |
|---|---|---|
| `citation_entailment` | `entailed` settles a statement of a report. | The research model reads the statement, at most eight in one pass. |
| `claim_relation` | `supports` counts the passage as a corroboration. `contradicts` marks the claim. | The claim stays open. |
| `duplicate_finding` | `duplicate` merges two claims into one finding. | The two claims stay apart. |
| `source_relevance` | `yes` keeps the source out of the verification. | The source goes to the verification. |
| `primary_source_likelihood` | `yes` puts the source in the tier `primary`. | The source has no tier. |
| `source_dependence` | `dependent` joins two sources into one independence group. | The two sources stay apart. |
| `gap_importance`, `expected_novelty` | The rating moves the order of the follow-ups. | The rating has a tenth of the weight. |
| `answer_relevance`, `answer_correctness` | The verdict spares the check of the research model. | The research model checks the claim. |

## The limits

- **No human read the labels.** The hands are sessions of a coding agent. They agree with each other, and they can
  agree on a reading that a human does not accept. The control `s114` is one example. A human check of a sample of
  each type is the next step of the calibration.
- **The set comes from one week of runs of the development**, and 35 of its 74 runs are tasks of the benchmark, which
  are public.
- **The strata over-represent the disagreements.** See "The set".
- **The copies are easier than the natural items.** Each copy has one change, and the change is of one kind. The table
  by label shows the copies on their own lines.
- **One model has labels.** The measurement of 2026-12-09 compared `pplx-decider-v1.2`, `pplx-decider-v1.3`,
  `pplx-decider-flash-v1.2` and `pplx-decider-flash-v1.3`. Only `pplx-decider-v1.2` has a calibration, because the
  strata of the citations and of the relations read its answers. The build refuses the other three at its start.
- **The second hand of the gaps stays near the center.** It gave the level 3 to 113 of the 140 ratings. A rating is
  confirmed when the two levels are less than 1.5 apart, so most ratings are confirmed. The level of the first hand is
  the reference.
- **No measurement compares the shapes of a request.** The model card recommends one candidate by request when the
  candidates are independent, or small groups when the cost is more important. The worker sends 45 pairs of dependence
  in one request, 10 sources in one request, and up to 50 citations in one request. The first pass shows no effect of
  the size between 5 and 19 statements. At the cutoff of 0.92, the requests of 5 to 9 statements gave 29 certain
  answers in 62 (47 percent) with no wrong answer, and the requests of 10 to 19 statements gave 31 in 64 (48 percent)
  with no wrong answer. Nothing is measured above 19 statements, or on the 45 pairs of one request of dependence.
- **The rule in code of the duplicates decides 12 of the 66 paraphrases of the set apart.** The merge proposes them,
  and the rule then decides `distinct` before a model reads them, because `meaningDifferences` reads a difference of
  entity (9 pairs), of unit, of denominator or of negation between two statements that say the same thing. The hands
  say `duplicate`. This is a defect of the rule, and it is the same with Jev.
- **A statement alone can be above the context.** The passage of a statement is cut at 50,000 characters. A passage
  of many digits, or of another script, can have more than 32,000 estimated tokens alone. The adapter refuses the
  request, and a rule in code judges the statement.
- **The model card states that the training used sequences of about 32K tokens.** The largest request of the
  measurement had 22,614 tokens by the count of the provider. The adapter refuses a request whose state it estimates
  above 32,000 tokens, and its estimate was at least 1.3 times the count of the provider in the measurement.
- **The limiter knows one process only.** A second worker process that uses the same key sends its own 10 requests
  in each second, and the provider can refuse the requests above the limit.

## Cost and latency

The price is 0.02 USD for one million input tokens, and the output is free. Jev 1.14 costs 0.042 USD for one million.

The measurement of 2026-12-09 made 490 requests to `pplx-decider-v1.2`, for 2,368,892 input tokens and 0.047 USD.

| Requests | Count | Input tokens, median | Input tokens, p95 | Latency p50 | Latency p95 | Slowest |
|---|---|---|---|---|---|---|
| All | 490 | 3,322 | 18,502 | 447 ms | 948 ms | 1,421 ms |
| Citations and copies of statements | 86 | 7,213 | 18,420 | 630 ms | 910 ms | 990 ms |
| Relations | 104 | 3,207 | 21,102 | 489 ms | 1,110 ms | 1,421 ms |
| Sources | 222 | 3,377 | 4,590 | 452 ms | 625 ms | 1,303 ms |
| Duplicates | 42 | 200 | 238 | 241 ms | 517 ms | 564 ms |
| Intent | 36 | 448 | 487 | 266 ms | 614 ms | 631 ms |

Jev 1.14 answered the 222 requests of the sources in 203 ms (p50) and 240 ms (p95), and the 86 requests of the
citations in 225 ms and 382 ms. The decider costs 48 percent of the price of Jev for the same tokens. It is 2.2 to 2.8
times slower.

`pplx-decider-v1.3` was slower (p95 1,862 to 2,794 ms), and `pplx-decider-flash-v1.2` took 10,813 ms at the p95 on
the relation batches of the second run.

The provider admits 10 requests a second for one organization. The adapter waits in the limiter before it sends, and
the wait is in the time budget of the task. A run makes about 34 requests (see "The requests of the worker"). At the
limit, they take 3.4 seconds of the limiter in all. Several runs at one time share the limit, and a request can wait
longer than the budget of its task. The task then ends, and the judgments that it did not make stay uncertain.

## Replay the set and calibrate again

`--plan` prints the estimate and sends nothing. It needs no key:

```sh
bun eval/calibration/perplexity/replay.ts --plan
```

A replay is a paid call. Start it with the proxy of Varlock, as README.md states:

```sh
bash scripts/proxy.sh bun eval/calibration/perplexity/replay.ts --pass 2
```

The plan of 2026-12-10 is 1,347 items in 487 requests, for approximately 0.034 USD. The replay writes
`answers/pplx-decider-v1.2.pass-2.json` and refuses to write over a file that is there. It writes no file when a
request fails. `--types` selects the types, and `--max-usd` changes the limit of the cost (0.05 USD). `--model` selects
another model of the provider.

Then select the cutoffs again:

```sh
bun eval/calibration/perplexity/calibrate.ts answers/pplx-decider-v1.2.pass-2.json
bun eval/calibration/perplexity/calibrate.ts answers/pplx-decider-v1.2.pass-2.json --write
```

Copy the cutoffs to `MEASURED_PERPLEXITY_CALIBRATION`, and change `ANSWERS_OF_THE_CALIBRATION` to the new file. A test
compares the constant with the output of the rule.

Calibrate again when the model changes, when the text of a question changes, when the shape of a request changes, or
when the set grows. A cutoff of one model does not apply to another model.
