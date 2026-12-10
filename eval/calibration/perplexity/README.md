# The calibration of the Perplexity deciders

This directory holds the labeled decisions of the research runs, the rule that selects a cutoff for each decision
type, and the answers of `pplx-decider-v1.2`. `MEASURED_PERPLEXITY_CALIBRATION` in
`src/providers/perplexity/contract.ts` holds the cutoffs that the rule selects. A test of
`tests/calibration.perplexity.test.ts` keeps that constant equal to the output of the rule on the stored answers.

**The fourth pass calibrates the decider in the requests that the worker sends.** The replay of 2026-12-10 gave an
answer to each of the 1,347 items that reach the provider, in the requests that the adapter sends. The rule selects a
cutoff for nine of the ten decision types ("The result on the answers of the fourth pass"). `answer_relevance` has no
cutoff, so the research model checks each pivotal claim. The cutoff of the citations is 0.97. It settles 23 of the 133
natural statements of the set, with no wrong answer, and it refuses 19 of the 138 copies with one change. Jev 1.14 at
0.70 settles 31 of the 133 statements and refuses 16 that the hands accept. So the decider settles fewer statements of
the set, and more statements go to the research model ("The citations").

**A live run in the Fast mode keeps `jev`.** The provider admits 10 requests a second for one organization, and the
stage of the research of a run in the Fast mode sends about 30 requests at one time. The limiter holds the last ones
for 2.8 seconds. In the live runs of 2026-12-10, the decider examined 45 sources against 59 with Jev, and one branch
of six failed in one of two runs ("The limit of the rate in a live run").

## The files

| File | Content |
|---|---|
| `labels.json` | The set. An item is one decision with the text that the hands read and the labels of the two hands. The file holds no answer of a model. It is not in the repository (see below). |
| `set.ts` | The form of an item, of a file of labels, of a file of answers, of the blocks of dependence and of the stored requests of the citations, and the readers. |
| `dependence-blocks.json` | For each pair of `source_dependence`, the sources of the answer of the search that found the pair. One request of dependence holds these sources. It is not in the repository. |
| `citation-batches.json` | The requests of the citations that the worker stored: the statements of each request with the passage that each one cites, and the place of each statement of the set. The replay of the citations sends them. It is not in the repository. |
| `calibrate.ts` | The rule. It selects the cutoff of each decision type and prints the table of each type. |
| `replay.ts` | The replay of the set to one model through the API, in the requests that the worker sends through the adapter. |
| `answers/<model>.pass-<n>.json` | The answers of one pass of one model, by the id of the item. |
| `<model>.json` | The calibration: the cutoffs that the rule selected. |

**`labels.json`, `dependence-blocks.json` and `citation-batches.json` are not in the repository.** They hold the
questions, the claims and the passages of the live runs, and the repository is public. They are on the machine that
made the set, and `.gitignore` names them. On a machine without them, the tests that read the set do not run, and the
replay and the calibrator stop with a message that names the file. The other files are in the repository: a file of
answers holds the id of an item and the answer of a model, and no text.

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

A cutoff is valid in the shape of the request that the worker sends. With the adapter of Jev, the worker makes about
34 requests to the decision provider in one run. The table states the shape of the 2,398 requests of Jev that the two
databases store for 71 runs. The tokens are the count of the provider.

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
  sources gives 45 pairs. `dependence-blocks.json` holds the sources of the answer of each pair of the set. The adapter
  of Perplexity sends that request as it is, because its limit of the pairs is the limit of the worker.
- **Sources.** One source gives two questions, its relevance and its type. One request holds the readable sources of
  one answer of a search, 50 at the most. The stored requests held 5 sources at the most. The adapter of Perplexity
  sends 5 sources at the most in one request.
- **Relation of a claim.** One request holds at most 50 pairs of one task of verification. The adapter of Perplexity
  sends 10 pairs at the most in one request.
- **Citations.** One request holds at most 50 statements with the passage of each one, and at most 24,000 estimated
  tokens (`SCREENING_REQUEST_TOKENS`). The statements of one report go together. The adapter of Perplexity sends 20
  statements at the most in one request.
- **Duplicates.** One request holds one pair. A rule in code decides a pair before the provider when the normalized
  texts are the same (`duplicate`), or when the pair is not plausible (`distinct`): the two statements share fewer
  than two content words, or their similarity is below 0.5, or they differ in a date, a value, a unit, a negation, an
  entity or a geography.
- **Gaps.** One request holds the open gaps of one task of rating. Each text is cut to 600 code points.
- **Screening of a claim.** One request holds one claim with its evidence.

The adapter of Perplexity takes these limits from `MEASURED_PERPLEXITY_ITEMS_PER_REQUEST` in
`src/providers/perplexity/contract.ts`: `claims` is the limit of the relations, `citations` that of the citations,
`sources` that of the sources and `dependence` that of the pairs of dependence. The limit of the dependence is 50, the
limit of the worker, so the adapter does not cut a request of dependence. The worker sends a batch to the adapter, and
the adapter cuts it in parts of at most that many items. The parts go at one time, so a batch adds one round trip.
The adapter of Jev sends each batch in one request.

The replay sends each item in that shape, through the adapter of the build:

- Citations: the requests that the worker stored for the reports of the set (`citation-batches.json`), which hold 1
  to 19 statements. A copy goes in the request of its source, in the place of its source, and that request does not
  hold its source. So a copy is among the true statements of its report, as a false statement is in the draft of a
  live run.
- Relations: chunks of 10 pairs of one run.
- Duplicates: one pair in a request, for the 128 pairs that reach the provider only. The rule in code decides 92
  pairs: the 80 pairs with one changed number, where it decides `distinct` as the hands do, and 12 paraphrases,
  where it decides `distinct` and the hands say `duplicate` (`d76`, `d79`, `d96`, `d100`, `d101`, `d104`, `d106`,
  `d107`, `d112`, `d126`, `d132`, `d136`).
- Dependence: one request for a pair, over the sources of the answer of its search and each pair of that answer, in
  the order of the worker. It is the request of the worker.
- Sources: one question, in chunks of 5 sources (10 questions).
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

## The shape of a request changes the answers

The decider gives other answers to one item when the request holds more items. So the cutoffs of a calibration hold
for the size of the requests that gave the answers, and the adapter states that size. The measurements of 2026-12-10
on `pplx-decider-v1.2` compared the shapes. "Right" counts the answers whose label is on the side of 0.50.

| Decision type | Items in one request | Right | The rule on the answers |
|---|---|---|---|
| `claim_relation` (68 confirmed) | 1 pair | 66 | cutoff 0.85: 65 certain, 0 wrong |
| | 10 pairs of one run | 66 | cutoff 0.70: 66 certain, 0 wrong |
| | 50 pairs | 47 to 56 | no cutoff: 13 wrong and 5 costly |
| `source_dependence` (107 confirmed) | 45 pairs | 93 | cutoff 0.98: 61 certain, 3 wrong |
| | 10 pairs | 92 | cutoff 0.88: 82 certain, 4 wrong |
| `source_relevance` (149 confirmed) | 5, 8 or 10 sources | 144 in each shape | cutoffs 0.68, 0.63 and 0.74 |
| `primary_source_likelihood` (147 confirmed) | 5, 8 or 10 sources | 128, 125 and 124 | cutoffs 0.84, 0.93 and 0.96 |
| `citation_entailment`, 133 natural | the stored requests of the reports | 121 | |
| | the statements and the copies of one run, 13 at the most | 116 | |
| | the statements of all the runs together | 99 | |
| `citation_entailment`, 138 copies | the stored requests, a copy in the place of its source | 102 | 36 copies read as `entailed` |
| | the statements and the copies of one run | 130 | 8 copies read as `entailed` |

- **The relations.** A request of 50 pairs is too large. In that shape, the pairs at the positions 0 to 9 are right
  20 of 20, and the pairs after them are right 27 of 48. A request of 10 pairs gives the same count of right answers
  as 1 pair in a request, and the set needs 16 requests in the place of 69.
- **The dependence.** The count of the right answers is the same in the two shapes. The strength of the answers
  changes. In the requests of 45 pairs, 61 answers are certain at 0.98, and 3 of them are wrong. In the requests of
  10 pairs, 82 are certain at 0.88, and 4 are wrong. At 0.98, the decider judges `dependent` 6 of the 40 pairs that
  the hands label `dependent`. It judges 18 of them in the requests of 10 pairs. So in the request of the worker, two
  sources that depend on each other stay apart more often. Each request of 10 pairs holds the sources of the answer
  again, so the dependence of a run needs two to three times more tokens in that shape.
- **The sources.** The shape changes little. The cutoff of the type of the source moves from 0.84 to 0.96, because
  the answers near the cutoff move.
- **The citations.** A copy is difficult to see when it is in the place of its statement, among the true statements
  of its report: the decider reads 36 of the 138 copies as `entailed`. It reads 8 when the copies come with all the
  statements of their run. The replay uses the first shape, because it is the shape of a live run.

The model card recommends one candidate by request when the candidates are independent, or small groups when the cost
is more important. The adapter sends 10 pairs of a relation in a request. It sends the pairs of dependence of one
answer of a search in one request. A request of 10 pairs gives a lower cutoff, but it makes six requests for a search
of 10 sources in the place of one, and the limit of the rate of the provider stops the Fast mode ("The limit of the
rate in a live run").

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

A costly error is a wrong answer that changes what a report states with no further check. `RULES` in `calibrate.ts`
names the costly answers of each type:

| Decision type | A costly answer is a wrong | The other wrong answers |
|---|---|---|
| `citation_entailment` | `yes`: a false statement stays in the report. | A certain `no` on a true statement hedges or removes that statement. |
| `claim_relation` | `supports`: a passage counts as a corroboration. `contradicts`: a claim is marked as contradicted. | A certain `insufficient` leaves the claim open. |
| `duplicate_finding` | `duplicate`: two different claims become one finding. | A certain `distinct` keeps two copies apart. |
| `source_relevance`, `primary_source_likelihood` | `yes` | A certain `no` sends the source to a check, or leaves it without a tier. |
| `answer_relevance`, `answer_correctness` | `yes`: the research model does not check the claim. | A certain `no` causes a check that was not necessary. |
| `source_dependence`, `gap_importance`, `expected_novelty` | none: each error has the same cost. | |

The margin of 0.02 is there because the answer of the model to one request can differ in the second decimal place.

The rule stops when fewer than 20 answers are certain. A type with no cutoff that meets the conditions has no
threshold, and the build makes each judgment of that type uncertain.

## The result on the answers of the fourth pass

The fourth pass is the replay of 2026-12-10 in the requests that the adapter sends. It gave an answer to each of the
1,347 items that reach the provider. `ANSWERS_OF_THE_CALIBRATION` in `set.ts` names its file.

| Decision type | Cutoff | Certain at the cutoff | Wrong near the cutoff | Costly near the cutoff | Upper limit of the wrong share |
|---|---|---|---|---|---|
| `citation_entailment` | 0.97 | 42 of 271 | 0 | 0 | 3.6 % |
| `claim_relation` | 0.70 | 66 of 68 | 0 | 0 | 3.9 % |
| `duplicate_finding` | 0.76 | 104 of 119 | 2 | 0 | 5.6 % |
| `source_relevance` | 0.68 | 136 of 149 | 1 | 0 | 3.2 % |
| `primary_source_likelihood` | 0.84 | 61 of 147 | 0 | 0 | 3.7 % |
| `source_dependence` | 0.98 | 61 of 107 | 3 | 0 | 10.0 % |
| `answer_relevance` | none | 0 | | | |
| `answer_correctness` | 0.77 | 153 of 173 | 0 | 0 | 1.7 % |
| `gap_importance` | 0.50 | 58 of 65 | 0 | 0 | 4.5 % |
| `expected_novelty` | 0.50 | 58 of 70 | 0 | 0 | 4.5 % |

"Near the cutoff" is at the cutoff and at 0.02 below it. The 119 pairs of `duplicate_finding` are the confirmed pairs
that reach the provider.

The certain answers at the cutoff, by the label of the first hand:

- `citation_entailment` at 0.97: `entailed` 20 of 80 (all `yes`), `minor` 3 of 52 (all `yes`), `not_entailed` 0 of
  1. The decider refuses 19 of the 138 copies with one change, and it accepts none.
- `claim_relation` at 0.70: `supports` 20 of 20, `insufficient` 44 of 46, `contradicts` 1 of 1, `minor` 1 of 1
  (`supports`).
- `duplicate_finding` at 0.76: `distinct` 27 of 35, `duplicate` 23 of 30, with 2 wrong. The decider recognizes 54 of
  the 54 pairs of a copy.
- `source_relevance` at 0.68: `yes` 125 of 134, `no` 11 of 15, with 1 wrong.
- `primary_source_likelihood` at 0.84: `yes` 55 of 87, `no` 6 of 60.
- `source_dependence` at 0.98: the pairs that the hands label `dependent` give `dependent` 6 times and
  `independent` 3 times, of 40. The pairs that the hands label `independent` give `independent` 52 times, of 67.
- `answer_correctness` at 0.77: `yes` 104 of 115, `no` 2 of 3. The decider recognizes 47 of the 55 copies of a claim.
- `gap_importance` at 0.50: 58 of 65. `expected_novelty` at 0.50: 58 of 70.

### The citations

The 271 confirmed statements of the citations are 133 natural statements and 138 copies with one change. The table
counts the certain answers at each cutoff, with the natural statements and the copies apart:

| Cutoff | Natural: certain | Natural: wrong | Copies: certain | Copies: wrong (read as `entailed`) |
|---|---|---|---|---|
| 0.70 | 118 | 7 | 114 | 23 |
| 0.80 | 100 | 3 | 93 | 15 |
| 0.85 | 85 | 2 | 72 | 6 |
| 0.90 | 74 | 2 | 60 | 4 |
| 0.95 | 42 | 0 | 30 | 0 |
| 0.97 | 23 | 0 | 19 | 0 |
| 0.98 | 11 | 0 | 11 | 0 |

- **At 0.97, the decider settles 23 of the 133 natural statements (17 percent) and refuses 19 of the 138 copies.**
  The other 110 natural statements go to the research model, which reads at most 8 in one pass. The statements that it
  does not read stay unsettled. In the live runs of 2026-12-10, 23 of the 26 statements of the three reports reached
  0.97 (12 of 12, 7 of 7 and 4 of 7). The strata of the set hold more answers of a low strength than a live run, so
  the share of the set is a low estimate.
- **At 0.50, the decider reads 36 of the 138 copies as `entailed`.** They are 13 of the 43 copies with one changed
  number, 7 of the 27 with the opposite direction, 6 of the 23 with another entity, 6 of the 11 with another
  qualifier, 2 of the 25 with the opposite negation and 2 of the 3 with an added part. It reads none of the 5 copies
  with another date and none of the copy with another unit. So the label of the decider alone is not safe for a
  statement of a report, and the cutoff is necessary.
- **A wrong answer on a natural statement is a certain `no` on a statement that the hands accept.** The worker hedges
  or removes a statement of one source with that verdict, and it sends a synthesis to the research model.
- **Two copies have the strength 0.94 for `entailed`.** One has a changed number and one has another qualifier. They
  are the two costly errors that stop the rule from 0.94 to 0.96.
- **The third pass agrees with the fourth pass.** It sent the same requests of the citations. At 0.97, it settles 24
  natural statements and refuses 19 copies. At 0.70, 5 of its answers on a natural statement are wrong, and 7 of the
  fourth pass are wrong. The strength of an answer moves a little from one request to the next. For this reason, the
  rule counts the errors at the cutoff and at 0.02 below it.
- **Jev 1.14 at 0.70, on the same stored requests (2026-12-09), is certain on 47 of the 133 natural statements.** 31
  are `yes` and 16 are `no`. The 16 are wrong. The cutoff of 0.70 is the value of the documentation of the provider,
  and the set has no calibration for Jev.
- **The strength of the decider on the drafts of 2026-12-09.** On the 290 statements of 36 drafts, 87 percent of the
  answers had a strength of 0.70 or more, 78 percent of 0.80 or more, 59 percent of 0.90 or more, and 19 percent of
  0.98 or more.

### `answer_relevance`

No cutoff of `answer_relevance` meets the conditions. At 0.50, the decider is certain on the 110 confirmed items,
with 17 wrong and 4 costly. At 0.88, it is certain on 34, with 1 wrong, and the upper limit of the wrong share is
10.7 percent. So each judgment of that type is uncertain, and the research model checks each pivotal claim.

### The four passes

- **The first pass** is the measurement of 2026-12-09. It gave an answer to 572 items. Its citations are the stored
  requests of the reports, with the natural statements only.
- **The second pass** (2026-12-10) gave an answer to each item, but in other shapes: 50 pairs of a relation in a
  request, 45 pairs of dependence, 10 sources, and the citations of all the runs together in 21 requests. On these
  answers, the rule selects no cutoff for `claim_relation` (13 wrong and 5 costly) and none for `answer_relevance`.
  It selects 0.89 for the citations, where 6 answers are wrong near the cutoff.
- **The third pass** sends the shape of the adapter with 10 pairs of dependence in a request. Its dependence gives the
  cutoff 0.88, and its other answers agree with the fourth pass.
- **The fourth pass** sends the requests of the adapter with the request of the worker for the dependence, and its
  answers are the base of the calibration.

## The limit of the rate in a live run

The provider admits 10 requests a second for one organization. The adapter waits in the limiter before it sends, and
the wait is in the time budget of the task. The stage of the research of a run in the Fast mode makes its requests
together: the searches of one wave end at one time, and each search then sends the judgments of its sources. Each
search waits for these judgments before its branch continues.

The four runs of 2026-12-10 were made on one public topic of the benchmark, in the Fast mode, on the code of the
branch. The first used `jev`. The others used the decider: one with 10 pairs of dependence in a request, and two with
the request of the worker.

| | `jev` | Decider, 10 pairs | Decider, the request of the worker |
|---|---|---|---|
| Status of the run | `completed` | `partial` | `completed`, `completed` |
| Time of the run | 12.1 s | 11.3 s | 17.1 s, 11.7 s |
| Branches that succeeded | 6 of 6 | 1 of 6 | 6 of 6, 5 of 6 |
| Searches | 15 | 10 | 11, 11 |
| Sources examined | 59 | 44 | 45, 45 |
| Findings | 51 | 9 | 46, 42 |
| Required questions covered | 5 of 5 | 0 of 5 | 5 of 5, 4 of 5 |
| Requests of judgment | 37 | 70 | 34, 34 |
| Requests that failed | 1 | 22 | 0, 0 |
| Mean time of a request that succeeded | 347 ms | 1,849 ms | 1,634 ms, 1,442 ms |
| Statements settled by the provider | 7 | 12 | 7, 4 |
| Time of the verification | 2.0 s | 1.5 s | 6.8 s, 1.7 s |
| Charge of the run | 0.142 USD | 0.041 USD | 0.108 USD, 0.110 USD |

- **With 10 pairs of dependence, the run lost five branches of six.** Each search of 10 sources made 6 requests: one
  for its sources and five for its 45 pairs. 62 requests started in the same half second, with a time budget of 4.2
  seconds. The limiter passes 10 requests in each window of 1.1 seconds, so 22 requests ended at their deadline. The
  branches waited for their judgments, and the extraction of their claims had no time left.
- **In the request of the worker, each search makes 3 requests.** The adapter sends 5 sources in one request, so a
  search sends 2 requests for its sources and 1 for its dependence. 30 requests started in one second, and the limiter
  passed them in 2.8 seconds. No request failed.
- **The wait is a cost for the research.** The judgments of the branches that were last in the limiter came 2.8
  seconds after the start of their request, and Jev answers in 0.35 seconds. The two runs examined 45 sources against
  59 with Jev, and they found 46 and 42 findings against 51. In the third run, the judgment of dependence of one
  branch waited 2.8 seconds in the limiter, and the extraction of its claims ended 1 millisecond after its deadline.
  That run covers 4 required questions of 5.
- **The verification is short when no escalation is necessary.** The decider settled 23 of the 26 statements of the
  three reports at 0.97 or more, and the research model read the other 3. In the second run, one answer took 6.8
  seconds for 13,110 tokens. No replay saw an answer slower than 1.4 seconds.

So the cutoffs and the requests of the adapter are correct, but the limit of the rate makes the decider slower than
Jev in the Fast mode. Each configuration has one run or two, and the searches of the web give different results in
each run.

A higher limit of the rate from the provider, or a worker that does not make a search wait for the judgment of its
pairs of dependence, can remove this cost. A run in the Deep mode has more time in its stage of the research. No run
of the Deep mode was made with the decider.

## What a cutoff changes in a run

The adapter reads the cutoff of the calibration for the model that the response names. A judgment is certain when the
strength of its answer is at or above the cutoff. The other judgments are uncertain, and the code of the worker treats
an uncertain judgment as a judgment that it must check again:

| Decision type | A certain answer | An uncertain answer |
|---|---|---|
| `citation_entailment` | `entailed` settles a statement of a report. `not_entailed` hedges or removes a statement of one source, and sends a synthesis to the research model. | The research model reads the statement, at most eight in one pass. The others stay unsettled. |
| `claim_relation` | `supports` counts the passage as a corroboration. `contradicts` marks the claim. | The claim stays open. |
| `duplicate_finding` | `duplicate` merges two claims into one finding. | The two claims stay apart. |
| `source_relevance` | `yes` keeps the source out of the verification. | The source goes to the verification. |
| `primary_source_likelihood` | `yes` puts the source in the tier `primary`. | The source has no tier. |
| `source_dependence` | `dependent` joins two sources into one independence group. | The two sources stay apart. |
| `gap_importance`, `expected_novelty` | The rating moves the order of the follow-ups. | The rating has a tenth of the weight. |
| `answer_relevance`, `answer_correctness` | The verdict spares the check of the research model. | The research model checks the claim. |

The calibration of the build has no cutoff for `answer_relevance`. So the research model checks each pivotal claim
of a required question.

Jev uses 0.70 for each type (`MEASURED_JEV_CALIBRATION`). That value comes from the documentation of the provider and
is not a calibration.

## The limits

- **No human read the labels.** The hands are sessions of a coding agent. They agree with each other, and they can
  agree on a reading that a human does not accept. The control `s114` is one example. A human check of a sample of
  each type is the next step of the calibration.
- **The set comes from one week of runs of the development**, and 35 of its 74 runs are tasks of the benchmark, which
  are public.
- **The strata over-represent the disagreements.** See "The set". So the errors of a model on the citations are
  probably more frequent in the set than in a live run.
- **The copies are easier than the natural items.** Each copy has one change, and the change is of one kind. The table
  by label shows the copies on their own lines.
- **One model has labels.** The measurement of 2026-12-09 compared `pplx-decider-v1.2`, `pplx-decider-v1.3`,
  `pplx-decider-flash-v1.2` and `pplx-decider-flash-v1.3`. Only `pplx-decider-v1.2` has a calibration, because the
  strata of the citations and of the relations read its answers. The build refuses the other three at its start.
- **The second hand of the gaps stays near the center.** It gave the level 3 to 113 of the 140 ratings. A rating is
  confirmed when the two levels are less than 1.5 apart, so most ratings are confirmed. The level of the first hand is
  the reference.
- **The cutoff of the citations settles few statements of the set.** It settles 17 percent of the natural statements
  of the set. The other statements need the research model, and the reports with many statements can have unsettled
  statements. In the live runs, 23 of the 26 statements of the reports reached the cutoff.
- **A certain `no` on a true statement is not a costly error in the rule.** It hedges or removes a true statement, and
  it adds no false statement. To count it as costly, add `no` to `costly` of `citation_entailment` in `RULES`. That
  change does not move the cutoff of the fourth pass, because no answer is wrong at 0.97.
- **The cutoff of `source_dependence` is at the edge of the condition.** The upper limit of the wrong share is 10.0
  percent at 0.98. At 0.96, at 0.97 and at 0.99, the limit is above 10 percent.
- **In the request of the worker, the decider finds few pairs that depend on each other.** It judges `dependent` 6 of
  the 40 pairs that the hands label `dependent`, and 3 of its 9 certain answers on these pairs are wrong. The set has
  no measurement of Jev on the same pairs. So the count of the independent sources of a report can be too high with
  the decider.
- **The decider gives one level less than the hands on `expected_novelty`.** It gives the level 3 to the 32 gaps that
  the hands label 4. The rule accepts that answer, because one level is less than 1.5.
- **The calibration holds for the measured shapes only.** The measurements cover the requests that the adapter sends:
  1 to 19 statements of the citations, 5 sources, 10 pairs of a relation, and the pairs of one answer of a search, 45
  at the most. The adapter sends 20 statements at the most, and the set has no stored request above 19 statements. A
  stored request of the dependence held 10 sources at the most, and no measurement compares it with a request of a
  block of more sources.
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

The third pass made 666 requests, for 2,323,462 input tokens and 0.047 USD: 359 ms at the p50, 916 ms at the p95 and
1,340 ms for the slowest answer. 170 requests are the citations (0.039 USD), because each copy is one request that
holds the stored request of its report.

The fourth pass made 666 requests, for 2,743,132 input tokens and 0.055 USD: 380 ms at the p50, 930 ms at the p95 and
1,401 ms for the slowest answer. Its requests of the dependence are larger than those of the third pass, because each
one holds the 45 pairs of its answer.

The provider admits 10 requests a second for one organization. The adapter waits in the limiter before it sends, and
the wait is in the time budget of the task. A run makes about 34 requests with Jev (see "The requests of the worker").
The two runs of the Fast mode with the adapter of Perplexity made 34 requests of judgment in all: 22 for the sources
(2 for each search), 11 for the dependence and 1 for the citations. A run with escalations makes more, because the
adapter sends 10 pairs of a relation in a request. The stage of the research sends about 30 of these requests at one
time, and the limiter holds the last ones for 2.8 seconds ("The limit of the rate in a live run"). Several runs at
one time share the limit, and a request can wait longer than the budget of its task. The task then ends, and the
judgments that it did not make stay uncertain.

## Replay the set and calibrate again

`--plan` prints the estimate and sends nothing. It needs no key:

```sh
bun eval/calibration/perplexity/replay.ts --plan
```

A replay is a paid call. Start it with the proxy of Varlock, as README.md states:

```sh
bash scripts/proxy.sh bun eval/calibration/perplexity/replay.ts --pass 5
```

The plan of the fourth pass was 1,347 items in 666 requests, for 0.066 USD, and the replay spent 0.055 USD. The replay
writes `answers/pplx-decider-v1.2.pass-5.json` and refuses to write over a file that is there. It writes no file when a
request fails. `--types` selects the types, and `--max-usd` changes the limit of the cost (0.07 USD). `--model` selects
another model of the provider.

The replay reads the three files of the set. It sends each item in the request that the worker sends through the
adapter, so a change of `MEASURED_PERPLEXITY_ITEMS_PER_REQUEST` changes the shape of the replay.

Then select the cutoffs again:

```sh
bun eval/calibration/perplexity/calibrate.ts answers/pplx-decider-v1.2.pass-5.json
bun eval/calibration/perplexity/calibrate.ts answers/pplx-decider-v1.2.pass-5.json --write
```

The argument is relative to this directory. Copy the cutoffs to `MEASURED_PERPLEXITY_CALIBRATION`, and change
`ANSWERS_OF_THE_CALIBRATION` to the new file. A test compares the constant with the output of the rule.

Calibrate again when the model changes, when the text of a question changes, when the shape of a request changes, or
when the set grows. A cutoff of one model does not apply to another model.
