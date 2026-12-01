import hashlib
import io
import json
import re
import tempfile
import unittest
from collections import Counter
from contextlib import redirect_stderr
from pathlib import Path

from eval.harness.__main__ import main
from eval.harness.manifests import SEED

ROOT = Path(__file__).resolve().parents[2]
MANIFESTS = ROOT / "eval" / "manifests"
DEVELOPMENT_COUNTS = {"draco": 8, "researchrubrics": 4}
HELD_OUT_COUNTS = {"draco": 12, "researchrubrics": 8}
PINS = ("publisher", "revision", "file", "sha256")


def manifest(name):
    return json.loads((MANIFESTS / name).read_text(encoding="utf-8"))


def pinned(pin):
    return {name: pin[name] for name in PINS}


def entries(data):
    return [dict(task, benchmark=benchmark) for benchmark, pin in data["benchmarks"].items() for task in pin["tasks"]]


class RepositoryManifestTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.development = manifest("development-v1.json")
        cls.heldout = manifest("held-out-v1.json")

    def test_the_development_set_has_the_twelve_tasks_of_the_inventory(self):
        development = self.development
        self.assertEqual((development["version"], development["subset"]), (1, "development"))
        self.assertEqual({name: len(pin["tasks"]) for name, pin in development["benchmarks"].items()}, DEVELOPMENT_COUNTS)

        inventory = (ROOT / "docs" / "upstream-inventory.md").read_text(encoding="utf-8")
        table = inventory.split("### 7.5 Stored baseline", 1)[1].split("The coverage labels are", 1)[0]
        rows = re.findall(r"^\| `([0-9a-f-]+)` \| (\d+) \|", table, re.MULTILINE)
        self.assertEqual([(task["id"], task["row"]) for task in entries(development)], [(task_id, int(row)) for task_id, row in rows])

    def test_the_repository_states_each_dataset_pin(self):
        inventory = (ROOT / "docs" / "upstream-inventory.md").read_text(encoding="utf-8")
        notice = (ROOT / "docs" / "attribution" / "notice-draft.md").read_text(encoding="utf-8")
        for data in (self.development, self.heldout):
            self.assertIn(data["upstream_commit"], inventory)
        for name, pin in self.development["benchmarks"].items():
            self.assertEqual(pinned(pin), pinned(self.heldout["benchmarks"][name]))
            self.assertIn(f"https://huggingface.co/datasets/{pin['publisher']} at revision `{pin['revision']}`", notice)
            self.assertIn(pin["sha256"], inventory)

    def test_the_heldout_set_is_outside_the_development_set_and_spreads_over_the_domains(self):
        heldout = self.heldout
        self.assertEqual((heldout["version"], heldout["subset"]), (1, "held-out"))
        development_ids = {task["id"] for task in entries(self.development)}
        for name, count in HELD_OUT_COUNTS.items():
            tasks = heldout["benchmarks"][name]["tasks"]
            ids = {task["id"] for task in tasks}
            self.assertEqual(len(tasks), count)
            self.assertEqual(len(ids), count)
            self.assertFalse(ids & development_ids)
            self.assertTrue(all(isinstance(task["row"], int) and task["stratum"].strip() for task in tasks))
            # The rule takes one task from a group before it takes a second one from any group.
            per_domain = Counter(task["stratum"].casefold() for task in tasks)
            self.assertLessEqual(max(per_domain.values()) - min(per_domain.values()), 1)
            self.assertGreaterEqual(len(per_domain), count / 2)

        selection = heldout["selection"]
        self.assertEqual((selection["version"], selection["seed"], selection["stratum"]), (1, SEED, "domain"))
        self.assertEqual(
            selection["development_sha256"],
            hashlib.sha256((MANIFESTS / "development-v1.json").read_bytes()).hexdigest(),
        )
        self.assertEqual(heldout["legacy_report_path"], self.development["legacy_report_path"])


def synthetic_rows(benchmark, size):
    """ Rows in the layout of each dataset. The domain has blanks and a mixed case, and each row has a score. """
    rows = []
    for number in range(size):
        domain = "  Alpha " if number % 2 else " beta"
        if benchmark == "draco":
            answer = {"sections": [{"id": "facts", "title": "Facts", "criteria": [{"requirement": "States a fact", "weight": 1}]}]}
            rows.append({"id": f"draco-{number:02d}", "problem": f"Question {number}", "answer": json.dumps(answer), "domain": domain, "score": number})
        else:
            rubrics = [{"criterion": "Names a source", "weight": 2, "axis": "citations"}]
            rows.append({"sample_id": f"rr-{number:02d}", "prompt": f"Prompt {number}", "rubrics": rubrics, "domain": domain, "score": number})
    return rows


IDENTIFIER = {"draco": "id", "researchrubrics": "sample_id"}
SIZES = {"draco": 15, "researchrubrics": 11}


class HeldoutCommandTests(unittest.TestCase):
    def setUp(self):
        self._temporary = tempfile.TemporaryDirectory()
        self.root = Path(self._temporary.name)
        self.paths = {}
        self.rows = {}
        self.pins = {}
        for name in SIZES:
            self.rows[name] = synthetic_rows(name, SIZES[name])
            self.paths[name] = self.root / f"{name}.jsonl"
            self.write_rows(name)
            self.pins[name] = {
                "publisher": f"synthetic/{name}",
                "revision": "synthetic",
                "file": f"{name}.jsonl",
                "sha256": self.digest(self.paths[name]),
                # Two development tasks, both of the domain `beta`.
                "tasks": [{"id": self.rows[name][row][IDENTIFIER[name]], "row": row} for row in (0, 2)],
            }
        self.development = self.root / "development.json"
        self.output = self.root / "heldout.json"
        self.args = ["select-heldout", "--development", str(self.development), "--output", str(self.output)]
        for name in SIZES:
            self.args.extend([f"--{name}", str(self.paths[name])])
        self.write_manifest()

    def tearDown(self):
        self._temporary.cleanup()

    def digest(self, path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def write_rows(self, name):
        data = "".join(json.dumps(row) + "\n" for row in self.rows[name])
        self.paths[name].write_text(data, encoding="utf-8")

    def write_manifest(self):
        manifest = {
            "version": 1,
            "subset": "development",
            "upstream_commit": "synthetic",
            "legacy_report_path": "eval/responses/{benchmark}/{task_id}.md",
            "benchmarks": self.pins,
        }
        self.development.write_text(json.dumps(manifest), encoding="utf-8")

    def test_the_selection_is_balanced_excludes_the_development_tasks_and_reads_no_score(self):
        main(self.args)
        first = self.output.read_bytes()
        main(self.args)
        self.assertEqual(first, self.output.read_bytes())
        heldout = json.loads(first)
        self.assertEqual(heldout["selection"]["development_sha256"], self.digest(self.development))

        for name, per_domain in (("draco", 6), ("researchrubrics", 4)):
            pin = heldout["benchmarks"][name]
            tasks = pin["tasks"]
            self.assertEqual({key: pin[key] for key in PINS}, pinned(self.pins[name]))
            self.assertEqual(len(tasks), HELD_OUT_COUNTS[name])
            self.assertEqual(Counter(task["stratum"] for task in tasks), {"Alpha": per_domain, "beta": per_domain})
            for task in tasks:
                self.assertEqual(self.rows[name][task["row"]][IDENTIFIER[name]], task["id"])
                self.assertNotIn(task["id"], {entry["id"] for entry in self.pins[name]["tasks"]})

        # Other scores in the dataset files change the digests, and the selection stays the same.
        for name in SIZES:
            for row in self.rows[name]:
                row["score"] = 1 - row["score"]
            self.write_rows(name)
            self.pins[name]["sha256"] = self.digest(self.paths[name])
        self.write_manifest()
        main(self.args)
        changed = json.loads(self.output.read_bytes())
        for name in SIZES:
            self.assertEqual(changed["benchmarks"][name]["tasks"], heldout["benchmarks"][name]["tasks"])

    def test_a_file_that_differs_from_its_pin_stops_the_command_and_keeps_the_output(self):
        main(self.args)
        first = self.output.read_bytes()
        for name in SIZES:
            with self.subTest(benchmark=name):
                data = self.paths[name].read_bytes()
                self.paths[name].write_bytes(data + b"\n")
                with redirect_stderr(io.StringIO()) as stderr, self.assertRaises(SystemExit) as failure:
                    main(self.args)
                self.assertEqual(failure.exception.code, 1)
                self.assertIn("does not match the pinned SHA-256 digest", stderr.getvalue())
                self.assertEqual(first, self.output.read_bytes())
                self.paths[name].write_bytes(data)

    def test_a_development_entry_that_names_another_task_stops_the_command(self):
        self.pins["researchrubrics"]["tasks"][1]["id"] = "rr-03"
        self.write_manifest()
        with redirect_stderr(io.StringIO()) as stderr, self.assertRaises(SystemExit) as failure:
            main(self.args)
        self.assertEqual(failure.exception.code, 1)
        self.assertIn("is not the task rr-03", stderr.getvalue())
        self.assertFalse(self.output.exists())

    def test_a_dataset_with_too_few_tasks_outside_the_development_set_stops_the_command(self):
        del self.rows["draco"][13:]
        self.write_rows("draco")
        self.pins["draco"]["sha256"] = self.digest(self.paths["draco"])
        self.write_manifest()
        with redirect_stderr(io.StringIO()) as stderr, self.assertRaises(SystemExit) as failure:
            main(self.args)
        self.assertEqual(failure.exception.code, 1)
        self.assertIn("needs 12 tasks outside the development set", stderr.getvalue())
