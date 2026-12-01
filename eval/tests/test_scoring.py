import json
import tempfile
import unittest
from pathlib import Path

from eval.harness import scoring
from eval.harness.datasets import Criterion, Task


def criterion(identifier, weight, section="facts"):
    return Criterion(id=identifier, text=identifier, weight=weight, section=section)


def task(benchmark, criteria):
    return Task(benchmark=benchmark, id="t-1", row=0, prompt="A question", criteria=tuple(criteria), fields={})


class ResearchRubricsTests(unittest.TestCase):
    def test_weighted_compliance_divides_by_the_positive_weights_and_is_not_clamped(self):
        criteria = [criterion("a", 2), criterion("b", 2), criterion("penalty", -1)]
        # A met penalty lowers the numerator. The denominator counts the positive weights only.
        self.assertEqual(scoring.researchrubrics_scores(criteria, {"a": True, "b": True, "penalty": True}),
                         {"weighted_compliance": 0.75, "pass_rate": 1.0})
        self.assertEqual(scoring.researchrubrics_scores(criteria, {"a": True, "penalty": True}),
                         {"weighted_compliance": 0.25, "pass_rate": 2 / 3})
        self.assertEqual(scoring.weighted_compliance(criteria, {"penalty": True}), -0.25)

    def test_a_criterion_without_a_verdict_counts_as_not_met(self):
        scores = scoring.score_task(task("researchrubrics", [criterion("a", 1), criterion("b", 3)]), {"b": True})
        self.assertEqual(scores, {"id": "t-1", "row": 0, "weighted_compliance": 0.75, "pass_rate": 0.5, "criteria": 2, "met": 1})

    def test_a_task_without_criteria_or_without_a_positive_weight_scores_zero(self):
        self.assertEqual(scoring.researchrubrics_scores([], {"penalty": True}),
                         {"weighted_compliance": 0.0, "pass_rate": 0.0})
        # The pass rate counts the criteria that are met, also a penalty.
        self.assertEqual(scoring.researchrubrics_scores([criterion("penalty", -1)], {"penalty": True}),
                         {"weighted_compliance": 0.0, "pass_rate": 1.0})


class DracoTests(unittest.TestCase):
    criteria = [criterion("p1", 1, "factual-accuracy"), criterion("penalty", -3, "factual-accuracy"), criterion("p2", 1, "citation-quality")]

    def test_the_normalized_score_is_the_compliance_in_the_range_from_zero_to_one(self):
        all_met = {"p1": True, "penalty": True, "p2": True}
        self.assertEqual(scoring.draco_scores(self.criteria, all_met)["normalized"], 0.0)
        self.assertEqual(scoring.draco_scores(self.criteria, {"p1": True, "p2": True})["normalized"], 1.0)
        self.assertEqual(scoring.draco_scores(self.criteria, {"p1": True})["normalized"], 0.5)

    def test_a_penalty_passes_when_the_report_does_not_meet_it(self):
        all_met = {"p1": True, "penalty": True, "p2": True}
        self.assertEqual(scoring.draco_pass_rate(self.criteria, all_met), 2 / 3)
        self.assertEqual(scoring.draco_pass_rate(self.criteria, {"p1": True, "p2": True}), 1.0)
        self.assertEqual(scoring.draco_pass_rate(self.criteria, {}), 1 / 3)

    def test_each_section_has_its_own_clamped_score(self):
        scores = scoring.draco_scores(self.criteria, {"p1": True, "penalty": True, "p2": False})
        self.assertEqual(scores["sections"], {"factual-accuracy": 0.0, "citation-quality": 0.0})
        scores = scoring.draco_scores(self.criteria, {"p1": True})
        self.assertEqual(scores["sections"], {"factual-accuracy": 1.0, "citation-quality": 0.0})

    def test_a_criterion_without_a_weight_counts_in_no_sum_and_never_passes(self):
        criteria = [criterion("zero", 0), criterion("p", 2)]
        scores = scoring.draco_scores(criteria, {"zero": True, "p": True})
        self.assertEqual((scores["normalized"], scores["pass_rate"]), (1.0, 0.5))

    def test_an_unknown_benchmark_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "Unknown benchmark"):
            scoring.score_task(task("other", []), {})


class TotalsTests(unittest.TestCase):
    def test_totals_are_the_means_of_the_scored_tasks(self):
        first = scoring.score_task(task("draco", [criterion("p", 1, "a"), criterion("q", 3, "b")]), {"p": True})
        second = scoring.score_task(task("draco", [criterion("r", 1, "a")]), {"r": True})
        # The first task meets one of its two criteria, with one quarter of the positive weights. The second task meets its one criterion.
        totals = scoring.totals("draco", [first, second])
        self.assertEqual(totals, {"tasks": 2, "score": 0.625, "pass_rate": 0.75, "sections": {"a": 1.0, "b": 0.0}})
        self.assertEqual(scoring.totals("researchrubrics", []), {"tasks": 0, "score": 0.0, "pass_rate": 0.0, "sections": {}})


class VerdictFileTests(unittest.TestCase):
    def test_each_task_with_a_verdict_file_is_scored_and_the_others_are_listed(self):
        tasks = [
            Task("draco", "t-1", 0, "q", (criterion("t-1:0", 1), criterion("t-1:1", 1)), {}),
            Task("draco", "t-2", 1, "q", (criterion("t-2:0", 2),), {}),
        ]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "t-2.jsonl").write_text(
                json.dumps({"task_id": "t-2", "criterion_id": "t-2:0", "met": False, "confidence": 0}) + "\n"
                + json.dumps({"task_id": "t-2", "criterion_id": "t-2:0", "met": True, "confidence": 1}) + "\n",
                encoding="utf-8",
            )
            result = scoring.score_verdict_files("draco", tasks, root)
        self.assertEqual(result["without_verdicts"], ["t-1"])
        # The last record of a criterion wins.
        self.assertEqual([(entry["id"], entry["normalized"], entry["met"]) for entry in result["tasks"]], [("t-2", 1.0, 1)])
        self.assertEqual(result["totals"], {"tasks": 1, "score": 1.0, "pass_rate": 1.0, "sections": {"facts": 1.0}})
