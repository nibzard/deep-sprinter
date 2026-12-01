import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from eval.harness import datasets


def draco_rows():
    answer = {
        "sections": [
            {"id": "factual-accuracy", "title": "Factual accuracy", "criteria": [
                {"id": "c1", "requirement": "States the total", "weight": 2},
                {"id": "c2", "requirement": "Names no closed shop", "weight": -1},
            ]},
            {"id": "citation-quality", "title": "Citation quality", "criteria": [
                {"id": "c3", "requirement": "Cites a source", "weight": 1.5},
            ]},
        ]
    }
    return [
        {"id": "d-1", "problem": "Which shop is open?", "domain": "Shopping/Product Comparison", "answer": json.dumps(answer)},
        {"id": "d-2", "problem": "Who wrote the law?", "domain": "Law", "answer": json.dumps({"sections": []})},
    ]


def rubric_rows():
    return [
        {"sample_id": "r-1", "prompt": "Plan a bridge", "rubrics": [
            {"criterion": "Names the load", "weight": 3, "axis": "correctness"},
            {"criterion": "Names the cost", "weight": 2.5, "axis": "completeness"},
        ], "domain": "Technical Documentation", "conceptual_breadth": 2, "logical_nesting": 1, "exploration": 3},
        {"sample_id": "r-2", "prompt": "Compare two fuels", "rubrics": [], "domain": "STEM"},
    ]


class LoaderTests(unittest.TestCase):
    def test_draco_criteria_count_over_all_sections_and_keep_their_section(self):
        first, second = datasets.load_tasks("draco", draco_rows())
        self.assertEqual([(task.id, task.row, task.prompt) for task in (first, second)],
                         [("d-1", 0, "Which shop is open?"), ("d-2", 1, "Who wrote the law?")])
        self.assertEqual([criterion.id for criterion in first.criteria], ["d-1:0", "d-1:1", "d-1:2"])
        self.assertEqual([criterion.text for criterion in first.criteria],
                         ["States the total", "Names no closed shop", "Cites a source"])
        self.assertEqual([criterion.weight for criterion in first.criteria], [2.0, -1.0, 1.5])
        self.assertEqual([criterion.section for criterion in first.criteria],
                         ["factual-accuracy", "factual-accuracy", "citation-quality"])
        self.assertEqual(first.fields, {"domain": "Shopping/Product Comparison"})
        self.assertEqual(second.criteria, ())

    def test_researchrubrics_criteria_use_the_weight_and_the_axis_of_the_rubric(self):
        # The axis of a rubric is its section. The domain and the three shape fields stay apart.
        first, second = datasets.load_tasks("researchrubrics", rubric_rows())
        self.assertEqual([criterion.id for criterion in first.criteria], ["r-1:0", "r-1:1"])
        self.assertEqual([criterion.weight for criterion in first.criteria], [3.0, 2.5])
        self.assertEqual([criterion.section for criterion in first.criteria], ["correctness", "completeness"])
        self.assertEqual(first.fields, {"domain": "Technical Documentation", "conceptual_breadth": 2, "logical_nesting": 1, "exploration": 3})
        self.assertEqual(second.fields["exploration"], "")

    def test_an_unknown_benchmark_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "Unknown benchmark"):
            datasets.load_tasks("other", [])


class SelectTests(unittest.TestCase):
    def test_select_tasks_keeps_the_order_of_the_manifest_and_reads_the_identifier_at_the_row(self):
        tasks = datasets.load_tasks("draco", draco_rows())
        pin = {"publisher": "p", "revision": "r"}
        selected = datasets.select_tasks(tasks, pin, [{"id": "d-2", "row": 1}, {"id": "d-1", "row": 0}])
        self.assertEqual([task.id for task in selected], ["d-2", "d-1"])

    def test_select_tasks_rejects_another_identifier_and_a_row_that_does_not_exist(self):
        tasks = datasets.load_tasks("draco", draco_rows())
        for entry in ({"id": "d-2", "row": 0}, {"id": "d-9", "row": 0}, {"id": "d-1", "row": 2}, {"id": "d-1", "row": -1}):
            with self.subTest(entry=entry), self.assertRaisesRegex(ValueError, "is not the task"):
                datasets.select_tasks(tasks, {"publisher": "p", "revision": "r"}, [entry])


class RowAndFetchTests(unittest.TestCase):
    def test_read_rows_checks_the_digest_before_it_parses_the_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "data.jsonl"
            data = b'{"id": "a"}\n\n{"id": "b"}\n'
            path.write_bytes(data)
            self.assertEqual(datasets.read_rows(path, hashlib.sha256(data).hexdigest()), [{"id": "a"}, {"id": "b"}])
            with self.assertRaisesRegex(ValueError, "does not match the pinned SHA-256 digest"):
                datasets.read_rows(path, "0" * 64)
            path.write_bytes(b"[1, 2]\n")
            with self.assertRaisesRegex(ValueError, "one JSON object per line"):
                datasets.read_rows(path, hashlib.sha256(path.read_bytes()).hexdigest())

    def test_the_link_of_a_pinned_file_names_the_publisher_the_revision_and_the_file(self):
        pin = {"publisher": "team/bench", "revision": "abc123", "file": "test.jsonl", "sha256": "0" * 64}
        self.assertEqual(datasets.dataset_url(pin), "https://huggingface.co/datasets/team/bench/resolve/abc123/test.jsonl")
        self.assertEqual(datasets.cached_path("cache", pin), Path("cache") / "team__bench" / "abc123" / "test.jsonl")

    def test_fetch_dataset_checks_the_download_and_uses_the_file_of_the_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.jsonl"
            cache = root / "cache"
            data = b'{"id": "a"}\n'
            source.write_bytes(data)
            pin = {"publisher": "team/bench", "revision": "abc123", "file": "test.jsonl", "sha256": hashlib.sha256(data).hexdigest()}
            link = source.as_uri()

            path = datasets.fetch_dataset(pin, cache, url=link)
            self.assertEqual(path, cache / "team__bench" / "abc123" / "test.jsonl")
            self.assertEqual(datasets.read_rows(path, pin["sha256"]), [{"id": "a"}])
            # The cache has the file, so the command needs no link that works.
            self.assertEqual(datasets.fetch_dataset(pin, cache, url="file:///no/such/file"), path)

            # A download with another content leaves no file in the cache.
            source.write_bytes(b'{"id": "changed"}\n')
            with self.assertRaisesRegex(ValueError, "does not match the pinned SHA-256 digest"):
                datasets.fetch_dataset({**pin, "revision": "def456"}, cache, url=link)
            self.assertEqual(sorted(part.name for part in cache.rglob("*.*")), ["test.jsonl"])

            # A file of the cache that changed is an error. It does not replace itself.
            path.write_bytes(b'{"id": "changed"}\n')
            with self.assertRaisesRegex(ValueError, "does not match the pinned SHA-256 digest"):
                datasets.fetch_dataset(pin, cache, url=link)
