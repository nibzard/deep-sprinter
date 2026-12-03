# Calibration of the decisions of Jev

Task T035. The specification is in `spec.md`, Section 5.2 and Section 13.4.

The adapter of Jev makes 14 types of decisions. A threshold for each type decides when an
answer is certain. This directory holds the labeled decision set, the answers of the model
on that set, and the thresholds that the two passes confirm.

## Layout

| File | Content |
| --- | --- |
| `set.ts` | The types of the set and the builder. |
| `labels-*.ts` | The label files. Each label has its rationale and its provenance. |
| `build-set.ts` | Writes `decision-set.v1.json` from the label files. |
| `decision-set.v1.json` | The labeled decision set, version `decision-set-v1`. |
| `measure.ts` | Sends each group of the set through the adapter and writes the answers. |
| `answers/` | The answers of the four passes of the model `jev-1.14.0`. |
| `preregistration.md` | The rule of the analysis, written before the planned passes. |
| `analysis.ts` | The functions of the rule. They change no file and make no call. |
| `calibrate.ts` | Applies the rule to the four files of answers. |
| `results/jev-1.14.0.json` | The numbers of each decision type and the diagnostics. |
| `jev-1.14.0.json` | The `CalibrationSettings` value with the confirmed thresholds. |

## The decision set

The set is `decision-set.v1.json`. The sha256 of the file is
`918a7a6740d024363eabb5f44c382f54f87f379fa8f0a2dddba1a5be8dd76515`. The digest of the labels
and of the inputs is
`2a4ece2b80f3f6e147d0e38dcd620349c525f6b582357636abf9aa21452e1fbc`. Each file of answers
states the two values.

The set has three parts:

- `evidence`. The 31 files that the set reads, with the sha256 of each file.
- `groups`. One input of one method of the adapter. The measurement sends each group as
  the worker sends it.
- `items`. One labeled decision: the decision type, the group, the place in the result of
  the group, the label, the rationale and the provenance.

A group has one of two purposes. A group `calibration` selects a threshold. A group
`latency` is a call of one item. It measures the latency and the agreement with the call of
the batch that has the same item.

Each provenance states three members:

- `kind`. `live`: a fixture that records the answer of a live provider. `fixture`: data that
  a fixture of the repository states. `authored`: text written for the set.
- `from`. The file and the place in it.
- `labeling`. `by_construction`: the item was built to have the label. `agent_reading`: the
  labeler read the criteria and the text. `fixture_key`: a key of a fixture states the label.

One coding agent made each label (`labeler` of the set) on 2026-12-03. No human made a label.
The text of a question of a benchmark is not in the set. The set states the reference of the
question and the digest of its text, and `measure.ts` reads the text from the local cache of
the datasets.

### Composition

The set has 313 groups, 1082 labeled decisions and 72 exclusions. Of the labeled decisions,
1021 are in the groups of calibration and 61 in the groups of latency.

| Decision type | Labeled | Excluded | Labels in the groups of calibration |
| --- | ---: | ---: | --- |
| `classification` | 43 | 16 | comparison 7, extraction 8, lookup 18, synthesis 10 |
| `rating` | 24 | 0 | 0: 4, 1: 2, 2: 9, 3: 3, 4: 6 |
| `intent` | 43 | 16 | comparison 7, extraction 8, lookup 18, synthesis 10 |
| `complexity` | 55 | 4 | complex 12, moderate 25, simple 18 |
| `retrieval_route` | 47 | 12 | extract 13, search_deep 11, search_fast 23 |
| `source_relevance` | 146 | 13 | no 39, yes 97 |
| `primary_source_likelihood` | 153 | 6 | no 54, yes 88 |
| `claim_relation` | 195 | 1 | contradicts 73, insufficient 24, supports 82 |
| `duplicate_finding` | 41 | 1 | distinct 23, duplicate 18 |
| `gap_importance` | 34 | 2 | 0: 3, 1: 7, 2: 3, 3: 12, 4: 5 |
| `expected_novelty` | 35 | 1 | 0: 1, 1: 3, 2: 5, 3: 4, 4: 18 |
| `answer_relevance` | 35 | 0 | no 9, yes 26 |
| `answer_correctness` | 35 | 0 | no 18, yes 17 |
| `citation_entailment` | 196 | 0 | entailed 82, not_entailed 98 |

The provenance of the labeled decisions is 621 `live`, 345 `fixture` and 116 `authored`.
The labeling is 721 `agent_reading`, 327 `by_construction` and 34 `fixture_key`.

The text comes from these sources:

- The 117 results of the recorded live searches of T021 (seven queries, 2026-11-29).
- The four cases and the twelve documents of the fixture `modegolden`.
- The passages of a recorded live extraction of T021.
- The states of the recorded requests of the live smoke of T034 (`tests/fixtures/jev`).
- The questions and the gaps of the workloads of T004 (`eval/spikes/lib/workloads.ts`).
- The plans of the recorded streams of T018 (`tests/fixtures/cerebras`).
- Twelve tasks of the development manifest, by reference.
- Questions, screening items, duplicate pairs and ratings written for the set.

## Labeling guide

The criteria are those of the adapter, in `src/providers/jev/questions.ts`. The labeler read
each criterion and each text.

### Intent, complexity and retrieval route

- Intent. `lookup`: the question asks for a specific fact, figure, date or definition.
  `extraction`: the answer is structured data that the question pulls from a known set of
  sources. `comparison`: the question asks to compare two or more options, products or
  methods. `synthesis`: the question asks for an open analysis or a report that combines
  many sources.
- Complexity. `simple`: one fact, definition or figure that one source states. `moderate`:
  a few related points, or one comparison, that some sources answer. `complex`: an open
  analysis that combines many sources, causes or perspectives.
- Retrieval route. `search_fast`: a web search in the fast mode finds the sources.
  `search_deep`: the question is difficult or niche, or it needs the discovery of independent
  sources. `extract`: the answer is in a known set of sources whose content must be
  extracted.
- `classification` uses the same questions and the label of the intent. The adapter sends
  the names of the labels alone.

Three rules of reading apply:

1. The labeler reads each ask of the question. A question with asks of two kinds is an
   exclusion when a careful reader can dispute which kind is the final one.
2. A question that asks for one figure of a named page has two readings: lookup and
   extraction. It is an exclusion for the intent. Its route is `extract`.
3. When a fixture states a label and the reading of the criteria disagrees, the item is an
   exclusion. One item of the fixture `modegolden` is in this case: the fixture states
   `extraction` for a question that asks for one figure.

### Rating

A rating has five levels, from `Not at all` to `Fully`. Each prompt states requirements that a
reader can count, for example six numbers, four seasons, or a sentence of at most ten words.
The label is 4 when the candidate meets all the requirements, 3 when it meets almost all, 2
when it meets about half, 1 when it meets a small part, and 0 when it meets none. The items
are by construction, with one recorded item by reading.

### Source relevance and primary source

- Relevance. `yes` when the title or the excerpt states information that answers a part of
  the question. `no` when the source is about another subject, or when the excerpt has no part
  of the answer.
- Primary source. `yes` when the source is the origin of what its excerpt states: an official
  document of the party that made the decision or the measurement, original research, or the
  page of a project about its own project. `no` when the excerpt repeats what another source
  states, or does not show its origin. A document of a party about the product of another
  party is not primary.

Each group of the live searches also has three results of another query. Their relevance is
`no` by construction. Their label for the primary source is the reading of the result for its
own query. Each group of a case of `modegolden` also has three documents of another case, on
the same rule.

### Claim relation and citation entailment

- `supports`: the passage states or directly implies every part of the claim.
- `contradicts`: the passage states a different value, date or fact for the same point.
- `insufficient`: the passage lacks a needed part of the claim or is irrelevant.

A label `supports` is by reading, or by a key of a fixture. A label `contradicts` is by
construction where the claim changes one number, one date or one fact of a statement that the
passage makes. The batches also contain changes of a number in words and changes of a fact,
because no rule in code finds them. The label of the entailment of a citation is `entailed`
for a pair that supports and `not_entailed` for each other pair. Each pair goes to a group of
`judgeClaims` and to a group of `checkCitations`, so the two questions are measured on the same
pairs.

### Duplicate

`duplicate` when the two statements state the same fact with the same meaning, numbers, dates
and qualifiers. `distinct` when they state different facts, or when they differ in a number,
a date, a unit, a negation or an entity. The builder runs the lexical screen
(`duplicateByScreen`) on each pair and records its decision. The screen decides 8 pairs and
makes no call for them. The provider judges the other pairs.

### Gap importance and expected novelty

A gap has a question, the text that the evidence covers, and the text of the gap. Each rating
has five levels.

- Importance. `Critical` (4): the question has one ask and the gap is that ask. The main
  conclusion cannot stand without the gap. `Important` (3): a material part of the answer is
  weak without the gap, as when the question has more than one asked part and the gap is one
  of them. `Useful` (2): the gap strengthens the answer with a fact on the asked subject.
  `Minor` (1): a detail that does not change the answer. `Not needed` (0): the gap is about
  another subject, and the answer is complete without it.
- Expected novelty. The label states how much new information the gap adds to the covered
  text, by the levels of the adapter. `A new line` (4): the covered text has nothing on the
  asked part, and the evidence changes what the answer can state. `Much` (3): the covered
  text does not address the subject of the gap. `Some` (2): the covered text states the
  subject, and the gap is one aspect that the evidence lacks. `Little` (1): the gap is a
  detail of what the covered text states. `Nothing new` (0): the covered text states the gap.
  A gap of a captured plan has the covered text "No supported claims yet.". Its label is 3
  when the gap is a material part of the answer, and 2 when it strengthens the answer.

When a plan states the importance of the gap, the item has a `rule`: the importance of the
plan and the state of the coverage. The diagnostic of the gap weight reads it.

### Answer screening

- Relevance. `yes`: the answer answers the question, or a material part of it. `no`: the
  answer answers another question, or a negligible part of this question.
- Correctness. `yes`: the evidence states or directly implies every part of the answer, with
  the same numbers, units and dates. `no`: the evidence contradicts the answer, lacks a needed
  part, or is irrelevant.

Every item is pivotal.

### Exclusions

An item goes to `excluded` with its reason when a careful reader can dispute its label. The
measurement records the answer of an excluded item, and the analysis counts no error for it.
The excluded items with a wrong answer are not in any number of the results.

## Run

1. Build the set: `bun run eval/calibration/build-set.ts`. The build needs no key and no
   dataset.
2. Check the scripts without a call: `bun run eval/calibration/measure.ts --dry --pass 1
   --out <file>`. A fake transport answers. The 24 groups by reference need the local cache of
   the datasets for the text of their question (`eval/README.md`, "Get the datasets"). Without
   the cache, the script refuses these 24 groups and ends with the status 1.
3. Measure: `bun run eval/calibration/measure.ts --pass 1`, then `--pass 2`. Add
   `--form backticks` for the two passes of the form with backticks. The script reads the key
   from the variable `TYPESAFE_API_KEY` and writes the key nowhere. A pass with a failed group
   is not a measurement: run the pass again.
4. Calibrate: `bun run eval/calibration/calibrate.ts --version <model>`. The script makes no
   call. It refuses a file that states another set, a failed group, or two models.

The flags `--answers <dir>` and `--out <dir>` of `calibrate.ts` read and write outside the
repository, for a dry run.

## What the threshold changes in the worker

On 2026-12-03, the worker calls two methods of the decisions:

- `classifyIntent`. The worker reads the three labels (`src/worker/decisions.ts`). It does not
  read the flag `uncertain`. A threshold of `intent`, `complexity` or `retrieval_route`
  changes no behavior of the worker.
- `scoreGap` and `scoreGaps`. The worker reads the flag `uncertain` of each rating in the rank
  of a follow-up (`normalized()` in `src/worker/followup.ts`).

No other method has a call in `src` outside `src/providers`. The thresholds of the other
types are a measurement for the tasks that connect them.

## Results

The four passes ran on 2026-12-03 from 05:54 UTC to 05:57 UTC. The model `jev-1.14.0`
answered each call, and no group failed. `results/jev-1.14.0.json` states each number. The
rule is `preregistration.md`, and the results state the sha256 of that file and of
`analysis.ts`. `tests/calibration.test.ts` checks that `jev-1.14.0.json` is the value that
the stored results give.

### Thresholds

Seven of the 14 decision types have a confirmed threshold. A cell of the table states the
certain answers of the labeled answers in the groups of calibration, and then the wrong
answers among them.

| Decision type | Threshold | Pass 1 | Pass 2 | Baseline 0.7, pass 1 | Baseline 0.7, pass 2 |
| --- | ---: | --- | --- | --- | --- | --- |
| `intent` | 0.95 | 26 of 43, 0 wrong | 26 of 43, 0 wrong | 39 of 43, 4 wrong | 40 of 43, 4 wrong |
| `source_relevance` | 0.6 | 125 of 136, 6 wrong | 124 of 136, 4 wrong | 113 of 136, 3 wrong | 113 of 136, 4 wrong |
| `claim_relation` | 0.5 | 179 of 179, 2 wrong | 179 of 179, 1 wrong | 177 of 179, 1 wrong | 177 of 179, 1 wrong |
| `duplicate_finding` | 0.5 | 33 of 33, 0 wrong | 33 of 33, 0 wrong | 33 of 33, 0 wrong | 33 of 33, 0 wrong |
| `answer_relevance` | 0.65 | 29 of 35, 0 wrong | 28 of 35, 1 wrong | 26 of 35, 0 wrong | 26 of 35, 0 wrong |
| `answer_correctness` | 0.95 | 26 of 35, 0 wrong | 26 of 35, 0 wrong | 34 of 35, 6 wrong | 34 of 35, 6 wrong |
| `citation_entailment` | 0.5 | 180 of 180, 0 wrong | 180 of 180, 0 wrong | 176 of 180, 0 wrong | 177 of 180, 0 wrong |

The interval of Clopper–Pearson at 95 percent for the share of errors among the certain
answers:

- `source_relevance`: 1.8 to 10.2 percent on pass 1, and 0.9 to 8.1 percent on pass 2.
- `claim_relation`: 0.1 to 4.0 percent, and 0.0 to 3.1 percent.
- `answer_relevance`: 0.0 to 11.9 percent, and 0.1 to 18.4 percent.
- With 0 errors: 0 to 13.2 percent for 26 certain answers (`intent`, `answer_correctness`),
  0 to 10.6 percent for 33 (`duplicate_finding`), and 0 to 2.0 percent for 180
  (`citation_entailment`).

The value is `jev-1.14.0.json`. `CALIBRATED_JEV_CALIBRATION` in `src/providers/jev/contract.ts`
states the same thresholds. The adapter uses it when a caller states no calibration.

### Types without a threshold

The other seven types are `not_calibrated`. The adapter marks each of their judgments as
uncertain (`thresholdOf`), so their escalation rate is 100 percent with the value. The
third column states why no threshold of the grid was admissible on pass 1. The last two
columns use the same form as the table above, at the baseline 0.7.

| Decision type | Labeled | Reason on pass 1 | At 0.7, pass 1 | At 0.7, pass 2 |
| --- | ---: | --- | --- | --- |
| `classification` | 43 | Errors above 5 percent at each threshold with 20 certain answers or more: 5 of 41 wrong at 0.5, 3 of 39 at 0.6, 2 of 26 at 0.9 | 37 of 43, 3 wrong | 35 of 43, 3 wrong |
| `complexity` | 55 | 11 of 55 wrong at 0.5, 5 of 45 at 0.7, 2 of 24 at 0.95 | 45 of 55, 5 wrong | 45 of 55, 5 wrong |
| `retrieval_route` | 47 | 5 of 30 wrong at 0.5 and 2 of 24 at 0.55. At 0.6, 18 answers are certain, which is below 20. | 12 of 47, 0 wrong | 12 of 47, 0 wrong |
| `primary_source_likelihood` | 142 | 29 of 142 wrong at 0.5, 7 of 77 at 0.7, 2 of 34 at 0.85 | 77 of 142, 7 wrong | 82 of 142, 7 wrong |
| `rating` | 24 | No threshold has 20 certain answers (18 at 0.5) | 16 of 24, 0 wrong | 16 of 24, 0 wrong |
| `gap_importance` | 30 | No threshold has 20 certain answers (9 at 0.5) | 4 of 30, 0 wrong | 3 of 30, 0 wrong |
| `expected_novelty` | 31 | No threshold has 20 certain answers (12 at 0.5) | 1 of 31, 0 wrong | 1 of 31, 0 wrong |

The ratings of a gap are accurate, but their concentration is low. The position is at less
than 1.5 levels from the label on 29 of 30 answers (`gap_importance`) and on 30 of 31 and 29
of 31 (`expected_novelty`). So no threshold makes 20 of them certain.

`gap_importance` and `expected_novelty` have no threshold, so the worker now marks each gap
rating as uncertain. `normalized()` moves the rule value by 0.10 × confidence for each of
them. At the baseline, 4 of 30 (pass 1) and 3 of 30 (pass 2) ratings of importance were
certain, with the weight 0.25.

### Relevance recall, answers without support and escalation

- Relevance recall. A source with the label `yes` is certain and right on 81 of 97 answers
  (pass 1) and 82 of 97 (pass 2) at 0.6. At 0.7, it is 72 of 97 and 71 of 97.
- Answers without support that the code accepts. `claim_relation`: 0 of 97 on each pass.
  `citation_entailment`: 0 of 98. `answer_correctness`: 0 of 18.
- The smallest recall by class. `claim_relation`: 0.917 on pass 1 and 0.958 on pass 2, for
  the class `insufficient`. `answer_relevance`: 0.769 and 0.692, for the class `yes`.
  `answer_correctness`: 0.529 on each pass, for the class `yes`. `intent`: 0.5 on each pass,
  for the class `extraction`.
- Escalation rate, the share of the uncertain answers (pass 1; pass 2). `intent` 39.5 percent;
  39.5 percent. `source_relevance` 8.1; 8.8. `answer_relevance` 17.1; 20.0.
  `answer_correctness` 25.7; 25.7. `claim_relation`, `duplicate_finding` and
  `citation_entailment` 0; 0.
- Screening of a pivotal answer that the research model did not check. At the thresholds
  0.65 and 0.95, `escalationOf` gives on pass 1: `none` 22, `research_model` 1,
  `more_retrieval` 6, `both` 6. On pass 2: 22, 1, 5, 7. An escalation other than `none`
  occurs on 13 of 35 answers (37.1 percent) on each pass. At the baseline, each pass gives
  23, 0, 7, 5, so 12 of 35 (34.3 percent).

### Latency

A percentile is the nearest rank of the time of a call. Each cell states pass 1 and pass 2.

| Method | Decision types | Calls | p50 | p95 |
| --- | --- | ---: | --- | --- |
| `classifyIntent` | `intent`, `complexity`, `retrieval_route` | 59 | 179; 173 ms | 221; 205 ms |
| `classify` | `classification` | 59 | 181; 175 ms | 253; 222 ms |
| `judgeSources` | `source_relevance`, `primary_source_likelihood` | 11 (148 items) | 248; 240 ms | 420; 352 ms |
| `judgeClaims` | `claim_relation` | 16 (180 items) | 201; 207 ms | 289; 234 ms |
| `checkCitations` | `citation_entailment` | 16 (180 items) | 206; 203 ms | 276; 253 ms |
| `judgeDuplicate` | `duplicate_finding` | 34 | 179; 177 ms | 204; 248 ms |
| `scoreGaps` | `gap_importance`, `expected_novelty` | 4 (32 items) | 171; 183 ms | 215; 199 ms |
| `screenAnswer` | `answer_relevance`, `answer_correctness` | 35 | 178; 175 ms | 223; 243 ms |
| `score` | `rating` | 24 | 182; 172 ms | 206; 203 ms |

- Each pass of the form `adapter` makes 305 calls. p50 is 181 ms and 179 ms, p95 is 230 ms
  and 240 ms, and the maximum is 420 ms and 352 ms. Each pass uses 399,699 input tokens,
  33,965 and 33,963 output tokens, and 16,937 micro-USD.
- A call of one item is faster than a batch: `judgeSource` p50 174 ms and 183 ms,
  `judgeClaims` 184 ms and 179 ms, `checkCitations` 177 ms and 171 ms, `scoreGaps` 161 ms
  and 157 ms.
- Each pass of the form `backticks` makes 75 calls: p50 186 ms and 194 ms, p95 257 ms and
  264 ms, and 11,249 micro-USD.

### Diagnostics

A diagnostic changes no threshold.

- A call of one item and its batch. The two calls give the same label on 57 of 62 pairs
  (91.9 percent) on pass 1 and on 60 of 62 (96.8 percent) on pass 2. The mean absolute
  difference of the strengths is 0.052 and 0.061.
- Lexical screen of duplicates. The screen decides 8 pairs and makes no call for them. 6
  decisions are right. The screen declares `distinct` two pairs of paraphrases that are
  duplicates: `duplicate-2` ("Bun v1.4.5 was published on 19 November 2026." with "On 19
  November 2026, Bun v1.4.5 was released.") and `duplicate-9` ("Hourly and daily restrictions
  do not apply to Developer tier users." with "Developer tier users are not subject to hourly
  and daily restrictions."). The cause is the rule of entities (`namesEntity` in
  `src/research/evidence/similarity.ts`): a capitalized word at the start of a statement is
  not an entity when the next word starts with a lowercase letter. So a paraphrase that
  moves a name differs in `entity`. The provider judges the other 33 pairs, and it is right
  on each of them on each pass.
- The two forms of the instruction. The forms `adapter` (the path of the state without
  backticks) and `backticks` (the form that T004 measured) give the same label on 657 of 669
  answers (98.2 percent) on pass 1 and on 660 of 669 (98.7 percent) on pass 2.
  `citation_entailment`: 196 of 196 on each pass. `claim_relation`: 195 of 195 on each pass.
  `source_relevance`: 132 of 136, and 134 of 136. `primary_source_likelihood`: 134 of 142,
  and 135 of 142. So the instruction without backticks performs as the form with backticks
  on this set.
- The distance of a rating from the middle of the levels. For `rating`, a rule that keeps
  only the ratings at 1 level or more from the middle gives 11 of 24 certain answers with 0
  errors. At 1.5 levels or more, it gives 9 of 24 with 0 errors. The two counts are below
  20. The rule gives no certain answer for a label in the middle (the level 2), by
  construction. The rule changes nothing for the two types of a gap.
- The weight of a gap rating (Section 8 of the pre-registration). Each pass gives 37 tuples.
  The class `certain` has 4 tuples (pass 1) and 3 tuples (pass 2), with 1 influential item.
  The class `uncertain` has 33 and 34 tuples, with 0 influential items. The fitted weight is
  1.0, which is the limit of its range. Its error by cross-validation is the lower one, but
  the condition of 10 influential items is not met. The decision is `keep`: the weights
  0.25 and 0.10 stay.

### Cost

The four planned passes cost 56,372 micro-USD. An unplanned live pass ran before the
pre-registration, and it cost 16,937 micro-USD. Section "Disclosure" of
`preregistration.md` states it. The task cost 73,309 micro-USD in total, which is about
0.073 USD.

## Deviations after the snapshot

The evidence directory holds a copy of 15 files at 05:54:13 UTC, before the planned passes.
`preregistration.md`, `analysis.ts` and `decision-set.v1.json` did not change. So the sha256
of the first two files in the results, and the digest of the set in each file of answers, are
those of the snapshot. The other files changed in these ways:

1. `measure.ts` states the baseline calibration in the options of the adapter. Before, it
   used the default of the adapter, which was the baseline at that time. The four files of
   answers state 0.7 for each decision type, so the change has no effect on them. The file
   also exports `BACKTICK_METHODS`, which the test reads.
2. `calibrate.ts` compares the two forms by the label that the provider gave. Before, the
   comparison read the label of the set, so it found equal labels on each answer. An
   independent script found the defect. The repair changed four numbers in the results:
   `sameLabel` of `source_relevance` from 136 to 132 (pass 1) and from 136 to 134 (pass 2),
   and of `primary_source_likelihood` from 142 to 134 and from 142 to 135. A comparison of
   the results before and after the repair shows no other change.
3. `set.ts` reads the cache of the datasets at `${XDG_CACHE_HOME:-~/.cache}/deep-sprinter/datasets`,
   where the evaluation harness puts it. Before, it read `.cache` of the home directory
   only. The set does not change: a new build gives the same file.
4. `tests/calibration.test.ts` gained these assertions:
   - The default of the adapter equals the stored value.
   - A dry pass without the cache of the datasets refuses the 24 groups by reference, and
     answers each other group.
   - Each pass gives one answer to each item and to each exclusion of the groups of its form.
   - The rule of the tree gives the stored results on the stored answers.
   - A decision type has a threshold in the value only when pass 2 confirms the threshold of
     pass 1.

   The test no longer ends without an assertion when the file of the results is absent.

The independent script is in Python and uses no code of the analysis. It computed 170
numbers from the files of answers and from the set. Each number agrees with the results.

## Limits

- One coding agent made the labels. A human audit of a sample is an open part.
- The number of labeled decisions is small for these types: `rating` (24), `gap_importance`
  (30 in the groups of calibration) and `expected_novelty` (31).
- The items by construction are easier than the items of a live run.
- Seven types have no threshold. For `retrieval_route` (12 of 47 wrong on each pass) and
  `primary_source_likelihood` (29 of 142 and 24 of 142 wrong), many answers are wrong at each
  strength. More labeled rows alone may not calibrate these two types. This is an open
  question.
- The thresholds come from batches for `source_relevance`, `primary_source_likelihood`,
  `claim_relation`, `citation_entailment` and the two types of a gap. A call of one item
  gives another label than its batch on 5 of 62 pairs (pass 1) and on 2 of 62 (pass 2).
- The set has one model version, `jev-1.14.0`. A new version needs its own two passes on the
  set. Until then, each of its judgments is uncertain.
