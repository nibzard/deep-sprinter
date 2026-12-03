# Pre-registration of the calibration of Jev

Task T035, Deep Sprinter. Written on 2026-12-03, before the planned live passes.
`analysis.ts` implements this rule. The rule does not change after a pass. When a
defect in the code needs a repair after a pass, `README.md` states the repair as a
deviation.

## Disclosure: a pass that ran before this file

An unplanned live pass ran on 2026-12-03 from 05:17:37 UTC to 05:18:31 UTC. A
command that should show the message of an absent key started it, because the key is
set in the environment of the worker. The pass measured the 313 groups of the set. It
made 305 calls, and it used 399,699 input tokens and 33,967 output tokens, for a
charge of 16,937 micro-USD. The model `jev-1.14.0` answered each of the 305 calls.

The worker read the summary line of the command and the totals of the file. The worker
read no answer, no label of the provider and no strength. The file is outside the
repository, in the evidence directory of the task. The analysis does not read it.

The set changed after that pass, and only by additions. The run of the analysis on dry
answers found 30 answers without a label: the primary source of each source of another
subject in the groups of sources. The label file now states that label for each of the 30,
from the reading of the source for its own query. The unplanned pass measured the set with
the digest `eb6b65b788b42250bdfa10498124da6b4206cf670e1a272845864965d4e0d66b`. The planned
passes use the set with the digest
`2a4ece2b80f3f6e147d0e38dcd620349c525f6b582357636abf9aa21452e1fbc`. A comparison of the two
files states 30 items more, no item less and no item changed. The groups and the exclusions
are equal.

The worker drafted this rule before the unplanned pass, and wrote this file after it. No file
states the time of the draft. The planned passes ran after the copy of this file in the
evidence directory.

## 1. The measurement

1. The set is `decision-set.v1.json`. The digest of the set (`set.digest` in each file
   of answers) names the labels and the inputs.
2. The form `adapter` sends each group through the method of the adapter, with the
   default configuration of the adapter and with the baseline calibration (0.7 for
   each decision type). The form `backticks` sends the groups of a relation, of a
   source and of an entailment with the path of the state in backticks in each
   instruction. That is the form that T004 measured.
3. Each form runs in two passes. A pass sends each group once, in the order of the
   set, with one call at a time.
4. A pass is a measurement when each group succeeds and one model version answers each
   group. Another pass runs in full in the other cases.
5. The files of answers record the strength of each answer. The strength is the
   probability of the label for a choice and for a judgment of two outcomes. For a
   rating, it is the concentration of the distribution on the levels. The strength does
   not depend on a threshold, so the analysis applies each threshold of the grid to the
   recorded strengths.
6. An answer is certain at a threshold `t` when its strength is at least `t`. An answer
   without a strength is uncertain at each threshold. This is the rule of `decided` in
   `src/providers/decisions/results.ts`.
7. Only the groups with the purpose `calibration` select a threshold. The groups with
   the purpose `latency` measure the latency and the agreement with a batch. A pair
   that the lexical screen decided (`duplicateByScreen`) makes no call. It selects no
   threshold, and it is not in the coverage of its type. Section 7 states its diagnostic.

## 2. Error

- A choice or a judgment of two outcomes is wrong when its label differs from the label
  of the set.
- A rating is wrong when its position is 1.5 levels or more from the label. Each rating
  of the set has five levels. A position at the middle of two adjacent levels is thus
  right.

## 3. Selection on pass 1

The selection uses the rows of the form `adapter` with the purpose `calibration`. For
each decision type:

1. The grid is 0.50, 0.55, 0.60, up to 0.95.
2. A threshold `t` is admissible when at least 20 answers of the type are certain at
   `t`, and when at most 5 percent of the certain answers are wrong
   (`20 × errors ≤ certain`).
3. The selected threshold is the smallest admissible threshold of the grid. It has the
   largest coverage of the admissible thresholds.
4. When no threshold is admissible, the type is `not_calibrated`.

## 4. Confirmation on pass 2

At the threshold that pass 1 selected, pass 2 must satisfy the two conditions of
Section 3 again. Then the type is `confirmed`. Else the type is `not_confirmed`. A type
that is `not_calibrated` is `not_tested`.

## 5. The calibration value

`jev-<version>.json` is a `CalibrationSettings` value. It states `providerId` `jev`,
the `modelId` of the request, the version that answered, and a threshold for each type
that is `confirmed`. A type that is not confirmed has no threshold, so each of its
judgments is uncertain (`thresholdOf`). A threshold of another model version, or of
another adapter, comes only from its own measurement on this set.

## 6. Numbers of the results, for each decision type

The results state these numbers on each pass of the form `adapter`, at the threshold
that pass 1 selected. When pass 1 selected none, they use the baseline 0.7. The
results also state the same numbers at the baseline 0.7, for the comparison with T034.

1. Coverage: the certain answers divided by the labeled answers.
2. Errors among the certain answers: the count, the share, and the interval of
   Clopper–Pearson at 95 percent.
3. Errors among all the answers, certain or not.
4. Recall by class: the certain and right answers divided by the labeled answers of
   the class. The results state the smallest recall. For a judgment of two outcomes,
   the recall of `yes` (or of `duplicate`) is the relevance recall.
5. Unsupported accepted: for `claim_relation`, `citation_entailment` and
   `answer_correctness`, the certain answers `supports`, `entailed` or `yes` on the
   items with another label, divided by the items with another label.
6. Escalation rate: the share of the answers that are uncertain (1 − coverage). For the
   screening of an answer, the results also state the escalation that `escalationOf`
   decides for a pivotal answer that the research model did not check. They state the
   count by escalation on each pass, at the two thresholds of the calibration value and
   at the baseline.

## 7. Diagnostics

A diagnostic changes no threshold.

1. Cross-validation of the rule of selection on pass 1. Five folds come from the order
   of the identifiers. Each fold selects a threshold on the other folds, with the same
   rule. The smallest count is in proportion to the rows of the training (16 when the
   folds have the same size). The results state the five thresholds and the pooled
   certain answers and errors of the held-out folds.
2. Latency by method and by purpose on each pass and for each form: the calls, the
   items, the 50th and the 95th percentile and the maximum of the time of a call, the
   tokens, and the charge. A percentile is the nearest rank.
3. Agreement of a call of one item with the call of its batch: the share of equal
   labels, and the mean absolute difference of the strengths. Two ratings have equal
   labels when their positions are less than 0.5 levels apart.
4. Lexical screen of duplicates: the share of the right labels among the pairs that the
   screen decided.
5. The form `backticks`: for each type of the three methods, the share of equal labels
   between the two forms, and the coverage and the errors of each form at the threshold
   of the type (or at 0.7).
6. The distance of a rating from the middle of the levels, at the threshold of the type
   (or at 0.7): the errors of the certain answers at less than 1 level from the middle,
   and at 1 level or more. The coverage and the errors also come with a rule that keeps
   only the answers at 1 level or more from the middle, and with a rule that keeps the
   answers at 1.5 levels or more.
7. The weight of a gap rating: Section 8.

## 8. The weight of a gap rating

`normalized()` in `src/worker/followup.ts` moves the value of the rule `d` to
`d + m × w × (l̂ − d)`. In that expression, `l̂` is the position of the rating, `m` is
its concentration, and `w` is 0.25 for a certain rating and 0.10 for an uncertain
rating.

The tuples come from the labeled ratings of a gap whose item states a rule (an
importance of the plan and a state of the coverage). Each pass gives its tuples, with
the threshold of the calibration value for the type (or 0.7).

1. An item is influential when `m × |l̂ − d|` is 0.25 or more.
2. The fitted weight of a class is the value of `w` from 0 to 1 that gives the
   smallest squared error to the label of the item (`level ÷ 4`) on the tuples of the
   class. The classes are `certain` and `uncertain`.
3. The results compare the mean squared error of the fitted weight with the error of
   the proposed weight, by five folds.
4. The calibration replaces a weight only when the class has 10 influential items or
   more, and when the error of the fitted weight is the lower one. Else the proposed
   weights stay.

## 9. Not in the measurement

- Human labels. One coding agent made each label (`labeler` of the set).
- The request of a classification with described criteria (`live-choice-described`).
  The adapter sends the names of the labels alone.
- A new model version. It needs its own passes.
