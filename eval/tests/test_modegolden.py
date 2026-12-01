import json
import tempfile
import unittest
from pathlib import Path

from eval.harness.modegolden import score_report, score_reports


class ModegoldenTests(unittest.TestCase):
    def test_partial_match_uses_casefold_and_reported_confidence(self):
        score = score_report("STRASSE\n\n**Confidence:** HIGH\n", ["Straße", "bridge"], "low")
        self.assertEqual(score["matches"], 1)
        self.assertEqual(score["accuracy"], 0.5)
        self.assertFalse(score["fully_correct"])
        self.assertEqual(score["reported_confidence"], "high")
        self.assertEqual(score["brier"], 0.81)

    def test_report_without_confidence_uses_key_and_records_the_omission(self):
        score = score_report("The gate closed.\n", ["gate closed"], "low")
        self.assertTrue(score["fully_correct"])
        self.assertIsNone(score["reported_confidence"])
        self.assertEqual(score["used_confidence"], "low")
        self.assertEqual(score["brier"], 0.4489)

    def test_the_report_does_not_count_as_an_answer_a_question_that_states_it(self):
        # An answer that the question states is no evidence. The report holds the question as its title.
        score = score_report("# What time was high tide at Harbour Point?\n\nNo source answers this.\n", ["11:37"], "high")
        self.assertEqual((score["matches"], score["brier"]), (0, 0.81))

    def test_an_empty_report_or_an_empty_answer_key_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "report is empty"):
            score_report(" \n", ["a"], "low")
        with self.assertRaisesRegex(ValueError, "nonempty answers"):
            score_report("text", [" "], "low")


class ScoreReportsTests(unittest.TestCase):
    def test_each_case_of_the_key_is_read_sorted_and_totaled(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            key = {
                "second-case": {"expected_answers": ["42 dollars", "35 dollars"], "expected_confidence": "medium"},
                "first-case": {"expected_answers": ["11:37"], "expected_confidence": "low"},
            }
            (root / "key.json").write_text(json.dumps(key), encoding="utf-8")
            (root / "first-case.md").write_text("High water at 11:37.\n", encoding="utf-8")
            (root / "second-case.md").write_text("The ticket costs 42 DOLLARS.\n", encoding="utf-8")
            result = score_reports(root, root / "key.json")
        self.assertEqual(list(result["cases"]), ["first-case", "second-case"])
        self.assertEqual(result["cases"]["second-case"]["accuracy"], 0.5)
        self.assertEqual(result["totals"], {
            "cases": 2, "matches": 2, "expected": 3, "accuracy": 2 / 3, "fully_correct": 1, "mean_brier": 0.44225,
        })

    def test_a_report_that_does_not_exist_and_a_bad_case_id_are_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            key = {"Missing Case": {"expected_answers": ["a"], "expected_confidence": "low"}}
            (root / "key.json").write_text(json.dumps(key), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Invalid case ID"):
                score_reports(root, root / "key.json")
            key = {"missing-case": {"expected_answers": ["a"], "expected_confidence": "low"}}
            (root / "key.json").write_text(json.dumps(key), encoding="utf-8")
            with self.assertRaises(OSError):
                score_reports(root, root / "key.json")
