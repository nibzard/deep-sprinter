"""The scores of a batch, the comparison of two batches, the agreement with reference judges and the command `judge` (T043).

Each batch comes from stored reports through `stored.stored_batch`. A report of the tests ends with the verdicts that
it states: `<criterion id>+` is met, and `<criterion id>-` is not. The judge of the tests reads them, so the score of
each task is known before the batch runs.
"""

import contextlib
import copy
import hashlib
import io
import json
import math
from pathlib import Path
import shutil
import statistics
import tempfile
import unittest
from unittest import mock

from eval.harness import __main__ as cli, batch, grading, judges, results, runner, scoring, stored
from eval.harness.grading import Judge, Verdict
from eval.tests.api_stub import ApiStub
from eval.tests.bench_fixtures import BatchWatchdog, UPSTREAM_COMMIT

RETRIEVAL = "Parallel search with Exa as the complementary retrieval, in the test."
PARSE_FAILURE = "Failed to parse judge response: The answer states no JSON object."
# The tasks of the tests. For DRACO, each section has the weights of its criteria. For ResearchRubrics, each rubric
# has its weight and its axis. The order of the manifest is that of the files: DRACO, then ResearchRubrics.
DRACO = {
    "d-0": (("breadth-and-depth-of-analysis", (2.0, 1.0)), ("citation-quality", (-1.0,)), ("factual-accuracy", (1.0,)), ("presentation-quality", (1.0,))),
    "d-1": (("factual-accuracy", (1.0, 1.0)), ("presentation-quality", (1.0,))),
}
RR = {"r-0": ((3.0, "Explicit Criteria"), (0.5, "References"), (1.5, "Explicit Criteria")), "r-1": ((1.0, "Accuracy"), (1.0, "Accuracy"))}
# A SOTA writer of the family of the judge of the tests.
SOTA = {"writer_mode": "sota", "label": "smodel-5.2"}
THIRD = 1 / 3
# The class of the configuration as it is before a test replaces the name `Registry` of its module.
Configuration = judges.Registry


def registry_of_tests() -> judges.Registry:
    """ The committed configuration with one judge more: `stub`, the judge of the tests. """
    registry = Configuration()
    registry.data = copy.deepcopy(registry.data)
    registry.data["families"]["stub"] = {"labels": ["smodel"]}
    registry.data["judges"]["stub"] = {
        "adapter": "chat",
        "provider": "stub",
        "family": "stub",
        "model": "stub-model",
        "endpoint": "https://stub.invalid/chat",
        "key_env": "STUB_API_KEY",
        "prompts": {"draco": "draco-judge", "researchrubrics": "researchrubrics-judge"},
        "settings": {"reasoning_effort": "minimal", "max_output_tokens": 2048},
        "transport": {"attempts": 3, "timeout_seconds": 60},
        "context_tokens": {"request": 64000},
        "prices": {"input_usd_per_million": 1.0, "output_usd_per_million": 1.0},
    }
    return registry


REGISTRY = registry_of_tests()


class Marked(Judge):
    """
    The judge of the tests. A report states the verdicts: `<criterion id>+` is met, and `<criterion id>-` is not.
    `refuse` names the criteria whose call fails.
    """

    name = "stub"

    def __init__(self, price: float = 0.001, *, refuse=()):
        self.price, self.refuse, self.calls = price, frozenset(refuse), []

    def describe(self) -> dict:
        # The adapters state their pinned record, and the batch record adds the digest of the configuration.
        return dict(judges.record_of("stub", REGISTRY))

    def configuration(self) -> dict:
        return judges.configuration_of("stub", REGISTRY)

    def estimate_usd(self, task, criterion) -> float:
        return self.price

    def judge(self, task, criterion, report: str) -> Verdict:
        self.calls.append(criterion.id)
        if criterion.id in self.refuse:
            raise RuntimeError("The provider refused the call of the judge.")
        return Verdict(f"{criterion.id}+" in report, self.price, model="stub-model")


def rubric_dataset(root) -> tuple[Path, Path]:
    """ The two pinned files and the manifest of the tests. The result is the manifest and its cache directory. """
    root, pins = Path(root), {}
    for benchmark, tasks in (("draco", DRACO), ("researchrubrics", RR)):
        lines = []
        for task_id, stated in tasks.items():
            if benchmark == "draco":
                sections = [
                    {"id": name, "title": name, "criteria": [{"requirement": f"{task_id} states {index}.", "weight": weight} for index, weight in enumerate(weights)]}
                    for name, weights in stated
                ]
                lines.append(json.dumps({"id": task_id, "problem": f"Question of {task_id}", "answer": json.dumps({"sections": sections}), "domain": "engineering"}))
            else:
                rubrics = [{"criterion": f"{task_id} states {index}.", "weight": weight, "axis": axis} for index, (weight, axis) in enumerate(stated)]
                lines.append(json.dumps({"sample_id": task_id, "prompt": f"Question of {task_id}", "rubrics": rubrics, "domain": "science"}))
        data = ("\n".join(lines) + "\n").encode("utf-8")
        path = root / "cache" / "stub__bench" / "r1" / f"{benchmark}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        pins[benchmark] = {
            "publisher": "stub/bench",
            "revision": "r1",
            "file": f"{benchmark}.jsonl",
            "sha256": hashlib.sha256(data).hexdigest(),
            "tasks": [{"id": task_id, "row": row} for row, task_id in enumerate(tasks)],
        }
    manifest = root / "manifest.json"
    manifest.write_text(
        json.dumps({"version": 1, "subset": "development", "upstream_commit": UPSTREAM_COMMIT, "legacy_report_path": "eval/responses/{benchmark}/{task_id}.md", "benchmarks": pins}, indent=2) + "\n",
        encoding="utf-8",
    )
    return manifest, root / "cache"


def report(fillers: int, *verdicts: str) -> str:
    """ A report with `fillers` words and a line that states the verdicts of the judge of the tests. """
    return "# Report\n\n" + " ".join(["word"] * fillers) + "\n\nVerdicts: " + " ".join(verdicts) + "\n"


def stated(task_id: str, pattern: str) -> tuple[str, ...]:
    """ The verdicts of each criterion of a task: `+` is met, and `-` is not. """
    return tuple(f"{task_id}:{index}{mark}" for index, mark in enumerate(pattern))


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def reference(root, name: str, verdicts: dict[str, list]) -> Path:
    """
    A reference judge in the layout of the stored upstream results. `verdicts` maps a task id to one member per
    criterion: `None` states no record. A member is the verdict, or the text of a parse failure.
    """
    directory = Path(root) / name
    directory.mkdir(parents=True, exist_ok=True)
    for task_id, members in verdicts.items():
        lines = []
        for index, member in enumerate(members):
            if member is not None:
                failed = isinstance(member, str)
                lines.append(json.dumps({"criterion_id": f"{task_id}:{index}", "met": False if failed else member, "reasoning": member if failed else "The reference read the report."}))
        (directory / f"{task_id}.jsonl").write_text("".join(line + "\n" for line in lines), encoding="utf-8")
    return directory


class ResultCase(unittest.TestCase):
    """ A dataset with sections and a negative weight. The judge of the tests is in the configuration of the commands. """

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="t043-results-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        BatchWatchdog().install(self)
        self.manifest, self.cache = rubric_dataset(self.root)
        self.made = []
        self.cli_judge = Marked()

        def judge_of(name, **members):
            # The commands of the CLI build their judge through this name. An unknown judge gives the error of the configuration.
            if name != "stub":
                judges.entry_of(REGISTRY, name)
            return self.cli_judge

        for patcher in (mock.patch.object(judges, "Registry", return_value=REGISTRY), mock.patch.object(results, "Registry", return_value=REGISTRY), mock.patch.object(judges, "judge_of", side_effect=judge_of)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def batch(self, reports: dict, *, label="qwen-3.8-27b", name="deep-sprinter", **options) -> tuple[Marked, Path]:
        """
        A batch of the stored reports in `reports`. It maps `(benchmark, task id)` to `(filler words, the verdicts of
        the report)`. A task without an entry has no stored report. The result is the judge and the directory of the batch.
        """
        index = len(self.made)
        root = self.root / f"reports-{index}"
        for (benchmark, task_id), (fillers, *verdicts) in reports.items():
            path = root / benchmark / f"{task_id}.md"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(report(fillers, *verdicts), encoding="utf-8")
        judge = Marked(refuse=options.pop("refuse", ()))
        output = self.root / f"batch-{index}"
        # The copy of `bun run verify` is outside Git, so a batch of the tests states its build.
        options.setdefault("build", "test-build")
        with contextlib.redirect_stdout(io.StringIO()):
            stored.stored_batch(stored.StoredOptions(reports=root, label=label, output=output, name=name, retrieval=RETRIEVAL, manifest=self.manifest, cache=self.cache, **options), judge=judge, batch_id=f"batch-{index}")
        self.made.append(output)
        return judge, output

    def score(self, output, **options) -> dict:
        return results.score_batch(output, manifest=self.manifest, cache=self.cache, **options)

    def task_options(self) -> list[str]:
        return ["--manifest", str(self.manifest), "--cache", str(self.cache)]

    def quietly(self, *arguments):
        """ One command of the CLI without its printed lines. The result is its exit status. """
        with contextlib.redirect_stdout(io.StringIO()):
            return cli.main([*arguments])


class StoredBatchTests(ResultCase):
    def test_a_batch_of_stored_reports_copies_each_report_and_grades_the_copy(self):
        judge, output = self.batch({("draco", "d-0"): (5, *stated("d-0", "++++-")), ("researchrubrics", "r-0"): (0, *stated("r-0", "+--"))}, budget_usd=0.5)
        source = (self.root / "reports-0").resolve()
        run = read(output / batch.RUN_FILE)
        self.assertEqual(
            (run["kind"], run["batch_id"], run["writer_mode"], run["writer_label"], run["writer_family"], run["system"], run["retrieval"], run["budget_usd"], run["conditions"]),
            ("stored", "batch-0", "default", "qwen-3.8-27b", "qwen", {"name": "deep-sprinter", "path": str(source)}, {"conditions": RETRIEVAL}, 0.5, {}),
        )
        # The record names the judge before the first call, with the digest of its configuration.
        self.assertEqual(run["judge"], judges.record_of("stub", REGISTRY))
        self.assertEqual(run["judge"]["judge_sha256"], grading.judge_sha256(judge))
        results = read(output / batch.TASKS_FILE)
        self.assertEqual(
            [(result["benchmark"], result["id"], result["status"], result["reason"], result["grading"]["status"], result["grading"]["judged"]) for result in results],
            [("draco", "d-0", "completed", None, "graded", 5), ("draco", "d-1", "not_admitted", "no_stored_report", "not_graded", 0), ("researchrubrics", "r-0", "completed", None, "graded", 3), ("researchrubrics", "r-1", "not_admitted", "no_stored_report", "not_graded", 0)],
        )
        # A task without a stored report made no call. It is not unfinished work: the directory holds no report to grade.
        self.assertEqual((results[1]["detail"], results[1]["spend"], results[1]["grading"]["reason"]), (f"{source / 'draco' / 'd-1.md'} holds no report.", None, "no_report"))
        # The research stage ran outside the harness, so a task states no spend and no latency. It states the source of its report.
        self.assertEqual((results[0]["spend"], results[0]["seconds"], results[0]["stored_from"]), ({"known_usd": 0.0, "unknown_usd": 0.0, "reservation_usd": 0.0}, None, str(source / "draco" / "d-0.md")))
        # The copy has the bytes of the stored report, so each verdict has the digest of that report.
        copied = output / results[0]["report"]
        self.assertEqual(copied.read_bytes(), (source / "draco" / "d-0.md").read_bytes())
        stored_records = [json.loads(line) for line in (output / "verdicts" / "draco" / "d-0.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([record["report_sha256"] for record in stored_records], [hashlib.sha256(copied.read_bytes()).hexdigest()] * 5)
        self.assertEqual([record["met"] for record in stored_records], [True, True, True, True, False])
        # Eight calls of 0.001 USD. The budget of the batch covers the calls of the grading stage.
        summary = read(output / batch.SUMMARY_FILE)
        self.assertEqual(
            (summary["grading"], summary["budget"]["known_usd"], summary["budget"]["limit_usd"], summary["ok"]),
            ({"requested": True, "graded": 2, "incomplete": 0, "incomplete_reasons": {}, "not_graded": 2, "spend_usd": {"known_usd": 0.008, "unknown_usd": 0.0}}, 0.008, 0.5, False),
        )
        # A task of the manifest without a stored report is unfinished work, in the research stage and in the grading stage.
        self.assertEqual(
            [(entry["task"], entry["stage"], entry["status"], entry["reason"]) for entry in summary["unfinished"]],
            [("draco:d-1", "research", "not_admitted", "no_stored_report"), ("draco:d-1", "grading", "not_graded", "no_report"), ("researchrubrics:r-1", "research", "not_admitted", "no_stored_report"), ("researchrubrics:r-1", "grading", "not_graded", "no_report")],
        )

    def test_the_options_of_a_batch_of_stored_reports_are_checked_before_the_output_directory(self):
        root = self.root / "reports"
        (root / "draco").mkdir(parents=True)
        (root / "draco" / "d-0.md").write_text(report(0, *stated("d-0", "+-+-+")), encoding="utf-8")
        output = self.root / "out"
        valid = {"label": "qwen-3.8-27b", "manifest": self.manifest, "cache": self.cache, "build": "test-build"}
        cases = (
            ({"label": " "}, "State the model that wrote the reports in --writer-label."),
            ({"writer_mode": "frontier"}, "writer_mode must be one of"),
            ({"concurrency": 0}, "concurrency must be 1 or more."),
            ({"limit": 0}, "limit must be 1 or more."),
            ({"budget_usd": 0}, "The budget of a batch must be above zero."),
        )
        for members, message in cases:
            with self.subTest(members=members), self.assertRaisesRegex(ValueError, message), contextlib.redirect_stdout(io.StringIO()):
                stored.stored_batch(stored.StoredOptions(reports=root, output=output, **{**valid, **members}), judge=Marked())
        # A directory without the reports of the tasks is an error before the output directory comes into being.
        with self.assertRaisesRegex(ValueError, "is not a directory with the reports"), contextlib.redirect_stdout(io.StringIO()):
            stored.stored_batch(stored.StoredOptions(reports=self.root / "absent", label="qwen-3.8-27b", output=output, manifest=self.manifest, cache=self.cache, build="test-build"), judge=Marked())
        self.assertFalse(output.exists())

    def test_the_grading_of_the_reports_of_a_batch_in_its_directory_keeps_the_verdicts_and_the_budget_of_the_batch(self):
        stub = ApiStub(delay=0.01)
        self.addCleanup(stub.close)
        output = self.root / "http"
        with contextlib.redirect_stdout(io.StringIO()):
            runner.http_batch(runner.HttpOptions(api=stub.origin, output=output, retrieval=RETRIEVAL, manifest=self.manifest, cache=self.cache, build="test-build", request_attempts=1, poll_interval_seconds=0.02))
        before = read(output / batch.BUDGET_FILE)
        first = Marked()
        with contextlib.redirect_stdout(io.StringIO()):
            summary = stored.grade_in_place(output, first, manifest=self.manifest, cache=self.cache)
        # The four reports of the API stand-in state no verdict, so the judge states each criterion as not met.
        self.assertEqual((len(first.calls), summary["grading"]["graded"], summary["ok"]), (13, 4, True))
        self.assertEqual(read(output / batch.RUN_FILE)["judge"], grading.describe(first))
        # The budget of the batch covers the research stage and the grading stage.
        after = read(output / batch.BUDGET_FILE)
        self.assertEqual((round(after["known_usd"] - before["known_usd"], 6), after["limit_usd"]), (0.013, 6.0))
        # A second call with the same judge makes no call: each verdict is good for the report, the rubric and the judge.
        again = Marked()
        with contextlib.redirect_stdout(io.StringIO()):
            stored.grade_in_place(output, again, manifest=self.manifest, cache=self.cache)
        self.assertEqual(again.calls, [])

        class OtherPrice(Marked):
            # The same configuration of verdicts, with another price and another limit of the request.
            def describe(self) -> dict:
                return {**super().describe(), "prices": {"input_usd_per_million": 99.0}, "context_tokens": {"request": 1}}

        # A price or a limit of the request that changed is not another judge: no verdict is graded again, the record
        # makes no history, and the spend of each task stays in the results.
        repriced = OtherPrice()
        with contextlib.redirect_stdout(io.StringIO()):
            stored.grade_in_place(output, repriced, manifest=self.manifest, cache=self.cache)
        self.assertEqual((repriced.calls, read(output / batch.RUN_FILE).get("judge_history")), ([], None))
        self.assertEqual(self.score(output)["summary"]["grading"]["spend_usd"], {"known_usd": 0.013, "unknown_usd": 0.0})
        # Another configuration of the same judge grades the reports again. The record keeps the earlier judge with its spend.

        class OtherModel(Marked):
            # The same name as `stub`, and another model.
            def configuration(self) -> dict:
                return {**super().configuration(), "model": "stub-model-2"}

            def describe(self) -> dict:
                return {**super().describe(), "model": "stub-model-2"}

        other = OtherModel()
        with contextlib.redirect_stdout(io.StringIO()):
            summary = stored.grade_in_place(output, other, manifest=self.manifest, cache=self.cache)
        self.assertEqual((len(other.calls), summary["grading"]["graded"]), (13, 4))
        run = read(output / batch.RUN_FILE)
        self.assertEqual((run["judge"]["judge_sha256"], run["judge_history"]), (grading.judge_sha256(other), [{**grading.describe(repriced), "grading_spend_usd": {"known_usd": 0.013, "unknown_usd": 0.0}}]))
        self.assertEqual(round(read(output / batch.BUDGET_FILE)["known_usd"] - before["known_usd"], 6), 0.026)
        # The task options must give the tasks of the batch.
        with self.assertRaisesRegex(ValueError, "does not give the tasks of the batch"):
            stored.grade_in_place(output, other, manifest=self.manifest, cache=self.cache, limit=1)


class ScoreTests(ResultCase):
    def test_the_scores_keep_the_two_benchmarks_apart_and_count_only_the_tasks_without_a_missing_verdict(self):
        _, output = self.batch({("draco", "d-0"): (5, *stated("d-0", "++++-")), ("draco", "d-1"): (5, *stated("d-1", "+--")), ("researchrubrics", "r-0"): (0, *stated("r-0", "+--"))}, refuse={"d-1:2"})
        scored = self.score(output)
        self.assertEqual((scored["scoring_version"], scored["judge"], scored["human_check"]["task"], scored["batch"]), (scoring.SCORING_VERSION, judges.record_of("stub", REGISTRY), "T045", str(output)))
        self.assertEqual({name: scored["side"][name] for name in ("kind", "writer_label", "writer_family", "writer_mode")}, {"kind": "stored", "writer_label": "qwen-3.8-27b", "writer_family": "qwen", "writer_mode": "default"})
        draco = scored["benchmarks"]["draco"]
        # Two tasks: one graded, and one with a criterion without a verdict. The research stage completed the two.
        self.assertEqual((draco["metric"], draco["tasks"]), ("normalized", {"total": 2, "attempted": 2, "completed": 2, "graded": 1, "incomplete": 1, "not_graded": 0}))
        # A criterion with a negative weight lowers the score of DRACO when the report meets it, and the score of a section
        # stays in the range from 0 to 1. The totals are the means of the tasks without a missing verdict.
        self.assertEqual(draco["totals"], {"tasks": 1, "score": 0.6, "pass_rate": 0.6, "sections": {"breadth-and-depth-of-analysis": 1.0, "citation-quality": 0.0, "factual-accuracy": 1.0, "presentation-quality": 0.0}})
        graded, incomplete = draco["per_task"]
        self.assertEqual({name: graded[name] for name in ("id", "status", "grading", "criteria", "judged", "words", "report_sha256")}, {"id": "d-0", "status": "completed", "grading": "graded", "criteria": 5, "judged": 5, "words": 13, "report_sha256": hashlib.sha256(report(5, *stated("d-0", "++++-")).encode()).hexdigest()})
        self.assertEqual(graded["verdicts"], {"d-0:0": True, "d-0:1": True, "d-0:2": True, "d-0:3": True, "d-0:4": False})
        # A task with a missing verdict has no score. Its status of the research stage is apart from its grading.
        self.assertEqual((incomplete["id"], incomplete["status"], incomplete["grading"], incomplete["judged"], "score" in incomplete), ("d-1", "completed", "incomplete", 2, False))
        researchrubrics = scored["benchmarks"]["researchrubrics"]
        # ResearchRubrics states the weighted compliance and the pass rate apart. A criterion with a small weight counts less.
        self.assertEqual(researchrubrics["totals"], {"tasks": 1, "score": 0.6, "pass_rate": THIRD, "sections": {}})
        self.assertEqual((researchrubrics["metric"], researchrubrics["tasks"]), ("weighted_compliance", {"total": 2, "attempted": 1, "completed": 1, "graded": 1, "incomplete": 0, "not_graded": 1}))
        # The spend of the grading stage is that of the results of the tasks, so the call that failed stays in it as a
        # charge that is not known.
        self.assertEqual((draco["grading_spend_usd"], researchrubrics["grading_spend_usd"]), ({"known_usd": 0.007, "unknown_usd": 0.001}, {"known_usd": 0.003, "unknown_usd": 0.0}))
        # The latency is that of the calls that gave a verdict.
        self.assertEqual((draco["grading_latency_seconds"]["count"], researchrubrics["grading_latency_seconds"]["count"]), (7, 3))

    def test_a_verdict_counts_only_for_the_content_of_the_report_of_its_task(self):
        _, output = self.batch({("draco", "d-0"): (5, *stated("d-0", "++++-"))})
        # The report changes after the grading. The verdicts are good for the earlier content only.
        (output / "reports" / "draco" / "d-0.md").write_text(report(5, *stated("d-0", "-----")), encoding="utf-8")
        draco = self.score(output)["benchmarks"]["draco"]
        self.assertEqual((draco["tasks"]["graded"], draco["tasks"]["not_graded"], draco["totals"]["tasks"], draco["per_task"][0]["verdicts"], draco["totals"]["score"]), (0, 2, 0, {}, 0.0))

    def test_a_score_needs_the_configuration_that_the_judge_had_and_the_tasks_of_the_batch(self):
        _, output = self.batch({("draco", "d-0"): (5, *stated("d-0", "++++-"))})
        changed = registry_of_tests()
        changed.data["judges"]["stub"]["model"] = "stub-model-2"
        # A verdict of another configuration of the judge is not a verdict of the judge.
        with self.assertRaisesRegex(ValueError, "The configuration of the judge changed. Grade the reports again."):
            self.score(output, registry=changed)
        # The manifest and the limit must give the tasks of the batch.
        with self.assertRaisesRegex(ValueError, "does not give the tasks of the batch"):
            self.score(output, limit=1)
        self.assertEqual([task.id for _, _, task in results.tasks_of(output, self.manifest, self.cache)], ["d-0", "d-1", "r-0", "r-1"])
        # A batch that names no judge has no score until the command states the judge.
        (output / batch.RUN_FILE).write_text(json.dumps({**read(output / batch.RUN_FILE), "judge": None}), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "names no judge. Pass --judge."):
            self.score(output)
        self.assertEqual(self.score(output, judge="stub")["benchmarks"]["draco"]["tasks"]["graded"], 1)


class CompareTests(ResultCase):
    BASELINE = {("draco", "d-0"): (100, *stated("d-0", "++---")), ("draco", "d-1"): (100, *stated("d-1", "+--")), ("researchrubrics", "r-0"): (100, *stated("r-0", "+++")), ("researchrubrics", "r-1"): (100, *stated("r-1", "--"))}
    CANDIDATE = {("draco", "d-0"): (200, *stated("d-0", "+++++")), ("draco", "d-1"): (50, *stated("d-1", "+++")), ("researchrubrics", "r-0"): (100, *stated("r-0", "+-+"))}

    def compare(self, **options) -> dict:
        """ The comparison of the baseline with the candidate. The batches are in `self.made`. """
        allowed = options.pop("allow_same_family", False)
        self.batch(self.BASELINE)
        self.batch(self.CANDIDATE, **options)
        baseline, candidate = (self.score(output) for output in self.made[-2:])
        return results.compare(baseline, candidate, allow_same_family=allowed)

    def test_the_comparison_states_the_changes_the_wins_and_the_losses_and_the_counts_of_the_tasks(self):
        compared = self.compare()
        baseline, candidate = self.made
        self.assertEqual((compared["batches"], compared["judge"]), ({"baseline": str(baseline), "candidate": str(candidate)}, {name: judges.record_of("stub", REGISTRY)[name] for name in results.JUDGE}))
        self.assertEqual(compared["cross_family"], {"required": False, "ok": True, "judge_family": "stub", "sota_sides": [], "sota_writer_families": {}, "same_family_allowed": False})
        draco = compared["benchmarks"]["draco"]
        # The two DRACO tasks are graded on the two sides. The candidate meets the criterion of the penalty, and that lowers its score.
        self.assertEqual((draco["tasks"]["both_graded"], draco["tasks"]["change"], draco["tasks"]["not_graded_on_the_two_sides"]), (2, {"attempted": 0, "completed": 0, "graded": 0}, []))
        self.assertEqual((round(draco["scores"]["baseline"], 6), round(draco["scores"]["candidate"], 6), round(draco["scores"]["change"], 6)), (0.466667, 0.9, 0.433333))
        self.assertEqual({name: round(draco["scores"]["pass_rate"][name], 6) for name in ("baseline", "candidate", "change")}, {"baseline": 0.466667, "candidate": 0.9, "change": 0.433333})
        self.assertEqual((draco["scores"]["wins"], draco["scores"]["losses"], draco["scores"]["ties"]), (2, 0, 0))
        # The four dimensions of DRACO are apart.
        self.assertEqual(
            {name: tuple(round(member[key], 6) for key in ("baseline", "candidate", "change")) for name, member in draco["scores"]["sections"].items()},
            {"breadth-and-depth-of-analysis": (0.5, 0.5, 0.0), "citation-quality": (0.0, 0.0, 0.0), "factual-accuracy": (0.25, 1.0, 0.75), "presentation-quality": (0.0, 1.0, 1.0)},
        )
        self.assertEqual([(row["id"], row["outcome"], round(row["change"], 6)) for row in draco["per_task"]], [("d-0", "win", 0.2), ("d-1", "win", round(2 * THIRD, 6))])
        self.assertEqual(draco["per_task"][0]["baseline"], {"status": "completed", "grading": "graded", "words": 108, "score": 0.6, "pass_rate": 0.6, "sections": {"breadth-and-depth-of-analysis": 1.0, "citation-quality": 0.0, "factual-accuracy": 0.0, "presentation-quality": 0.0}})
        researchrubrics = compared["benchmarks"]["researchrubrics"]
        # The candidate has no stored report for r-1. That task takes part in no score, and the counts state it.
        self.assertEqual((researchrubrics["tasks"]["both_graded"], researchrubrics["tasks"]["not_graded_on_the_two_sides"]), (1, [{"id": "r-1", "baseline": "graded", "candidate": "not_graded"}]))
        self.assertEqual({name: (researchrubrics["tasks"][name]["attempted"], researchrubrics["tasks"][name]["completed"], researchrubrics["tasks"][name]["graded"]) for name in ("baseline", "candidate")}, {"baseline": (2, 2, 2), "candidate": (1, 1, 1)})
        self.assertEqual(researchrubrics["tasks"]["change"], {"attempted": -1, "completed": -1, "graded": -1})
        # The weighted compliance and the pass rate of ResearchRubrics are apart.
        # r-0 only: the baseline meets the three criteria, the candidate two. The criterion that it does not meet has a small weight.
        self.assertEqual((researchrubrics["scores"]["metric"], researchrubrics["scores"]["baseline"], researchrubrics["scores"]["candidate"], researchrubrics["scores"]["change"]), ("weighted_compliance", 1.0, 0.9, round(-0.1, 6)))
        self.assertEqual({name: round(researchrubrics["scores"]["pass_rate"][name], 6) for name in ("baseline", "candidate", "change")}, {"baseline": 1.0, "candidate": round(2 * THIRD, 6), "change": round(2 * THIRD - 1.0, 6)})
        self.assertEqual((researchrubrics["scores"]["wins"], researchrubrics["scores"]["losses"], researchrubrics["scores"]["sections"]), (0, 1, {}))

    def test_the_report_states_the_length_of_the_reports_with_the_outcomes(self):
        compared = self.compare()
        draco = compared["benchmarks"]["draco"]["length"]
        # The report of the candidate is longer for d-0 and shorter for d-1.
        self.assertEqual((draco["tasks"], draco["baseline"], draco["candidate"], draco["mean_change_of_words"]), (2, {"mean_words": 107.0, "median_words": 107}, {"mean_words": 132.0, "median_words": 132}, 25.0))
        self.assertEqual((draco["classes"], draco["outcomes_by_class"]), ({"longer": 1, "shorter": 1, "equal": 0}, {"longer": {"wins": 1, "losses": 0, "ties": 0}, "shorter": {"wins": 1, "losses": 0, "ties": 0}, "equal": {"wins": 0, "losses": 0, "ties": 0}}))
        # Two tasks are too few to state a correlation. The change at equal length is where the line through the two
        # tasks meets a ratio of the lengths of 1.
        regression = statistics.linear_regression([math.log(208 / 108), math.log(56 / 106)], [0.2, 2 * THIRD])
        self.assertEqual((draco["pearson_ln_length_ratio_change"], draco["change_at_equal_length"]), (None, round(regression.intercept, 6)))
        lines = results.report_lines(compared)
        for text in (
            "Judge stub (stub). Scoring scoring-1.",
            "baseline: deep-sprinter in " + str(self.made[0]) + ". Batch batch-0. Writer mode default, writer qwen-3.8-27b.",
            "candidate: deep-sprinter in " + str(self.made[1]) + ". Batch batch-1. Writer mode default, writer qwen-3.8-27b.",
            "Cross-family check: no side has a SOTA writer, so the comparison needs no judge of another family.",
            "draco: 2 tasks graded on the two sides.",
            "  Tasks: attempted 2 -> 2, completed 2 -> 2, graded 2 -> 2.",
            "  normalized: 0.4667 -> 0.9000 (+0.4333). Wins 2, losses 0, ties 0. Pass rate: 0.4667 -> 0.9000 (+0.4333).",
            "  Sections: breadth-and-depth-of-analysis 0.5000 -> 0.5000 (+0.0000), citation-quality 0.0000 -> 0.0000 (+0.0000), factual-accuracy 0.2500 -> 1.0000 (+0.7500), presentation-quality 0.0000 -> 1.0000 (+1.0000).",
            f"  Length: mean words 107.0 -> 132.0 (+25.0). Reports longer 1, shorter 1, equal 0. Ratio of the lengths from {math.exp(math.log(56 / 106)):.4f} to {math.exp(math.log(208 / 108)):.4f}. Change at equal length {regression.intercept:+.4f}. Correlation of the change with the length ratio: none.",
            "researchrubrics: 1 task graded on the two sides.",
            "  Tasks: attempted 2 -> 1, completed 2 -> 1, graded 2 -> 1.",
            "  weighted_compliance: 1.0000 -> 0.9000 (-0.1000). Wins 0, losses 1, ties 0. Pass rate: 1.0000 -> 0.6667 (-0.3333).",
            "  Tasks in no score: r-1 (graded / not_graded).",
        ):
            self.assertIn(text, lines)

    def test_a_comparison_with_a_sota_writer_needs_a_judge_of_another_family(self):
        # The writer of the candidate is of the family of the judge.
        with self.assertRaisesRegex(ValueError, "The judge stub is of the family stub, and that is the family of the SOTA writer of the candidate side. A comparison with a SOTA writer needs a judge of another family"):
            self.compare(**SOTA)
        compared = self.compare(**SOTA, allow_same_family=True)
        self.assertEqual((compared["sides"]["candidate"]["writer_family"], compared["cross_family"]), ("stub", {"required": True, "ok": False, "judge_family": "stub", "sota_sides": ["candidate"], "sota_writer_families": {"candidate": "stub"}, "same_family_allowed": True}))
        self.assertIn("Cross-family check: the judge is of the same family as the SOTA writer of the candidate side.", results.report_lines(compared))
        # A writer of the family of GPT or of Claude: the judge of the tests is of another family.
        compared = self.compare(writer_mode="sota", label="gpt-5.2")
        self.assertEqual(compared["cross_family"], {"required": True, "ok": True, "judge_family": "stub", "sota_sides": ["candidate"], "sota_writer_families": {"candidate": "gpt"}, "same_family_allowed": False})
        self.assertIn("Cross-family check: the judge is of another family than the SOTA writer of the candidate side.", results.report_lines(compared))
        # The family of the SOTA writer is unknown when its label names no family, and the comparison states that it is not of another family.
        with self.assertRaisesRegex(ValueError, "The family of the SOTA writer of the candidate side is unknown: mystery-9"):
            self.compare(writer_mode="sota", label="mystery-9")

    def test_the_two_sides_need_one_judge_and_one_version_of_the_scoring(self):
        compared = self.compare()
        candidate = self.score(self.made[1])
        with self.assertRaisesRegex(ValueError, "The two sides have different judges: stub and another. The comparison needs one judge for the two sides."):
            results.compare(compared, {**candidate, "judge": {**candidate["judge"], "name": "another"}})
        with self.assertRaisesRegex(ValueError, "The two sides have scores of different versions: scoring-1 and scoring-2."):
            results.compare(compared, {**candidate, "scoring_version": "scoring-2"})

    def test_the_length_control_on_a_line_and_without_enough_tasks(self):
        def row(before, after, change):
            return {"baseline": {"words": before}, "candidate": {"words": after}, "change": change, "outcome": results.outcome_of(change)}

        classes = {"longer": {"wins": 0, "losses": 0, "ties": 0}, "shorter": {"wins": 0, "losses": 0, "ties": 0}, "equal": {"wins": 0, "losses": 0, "ties": 1}}
        self.assertEqual(results.length_control([]), {"tasks": 0})
        self.assertEqual(
            results.length_control([row(100, 100, 0.0)]),
            {"tasks": 1, "baseline": {"mean_words": 100.0, "median_words": 100}, "candidate": {"mean_words": 100.0, "median_words": 100}, "mean_change_of_words": 0.0, "classes": {"longer": 0, "shorter": 0, "equal": 1}, "outcomes_by_class": classes, "pearson_ln_length_ratio_change": None, "change_at_equal_length": 0.0, "length_ratio": {"min": 1.0, "max": 1.0}, "equal_length_in_sample": True},
        )
        # A change that grows with the logarithm of the ratio of the lengths. The change at equal length is where the line of the least squares meets a ratio of 1.
        line = results.length_control([row(100, 100 * 2**ratio, 0.1 + 0.2 * ratio) for ratio in (-2, -1, 0, 1, 2)])
        self.assertEqual((line["pearson_ln_length_ratio_change"], line["change_at_equal_length"], line["classes"], line["length_ratio"], line["equal_length_in_sample"]), (1.0, 0.1, {"longer": 2, "shorter": 2, "equal": 1}, {"min": 0.25, "max": 4.0}, True))
        # Without a report of about the length of its baseline, the change at equal length is an extrapolation and the lines state it.
        shorter = results.length_control([row(100, 100 * 2**ratio, 0.1 + 0.2 * ratio) for ratio in (-4, -3, -2)])
        self.assertEqual((shorter["length_ratio"], shorter["equal_length_in_sample"]), ({"min": 0.0625, "max": 0.25}, False))
        compared = self.compare()
        compared["benchmarks"]["draco"]["length"] = shorter
        # The line through the three changes meets a ratio of 1 at the change 0.1 of the model.
        self.assertIn("Ratio of the lengths from 0.0625 to 0.25. Change at equal length +0.1000, an extrapolation because no task has a ratio near 1.", [line for line in results.report_lines(compared) if "Change at equal length" in line][0])
        self.assertEqual(line["outcomes_by_class"], {"longer": {"wins": 2, "losses": 0, "ties": 0}, "shorter": {"wins": 0, "losses": 2, "ties": 0}, "equal": {"wins": 1, "losses": 0, "ties": 0}})
        # The correlation is that of Pearson, and the change at equal length is the intercept of the line of the least squares.
        ratios, changes = [math.log(2), math.log(0.5), 0.0, math.log(4)], [0.2, -0.1, 0.0, 0.3]
        scattered = results.length_control([row(100, round(100 * math.exp(ratio)), change) for ratio, change in zip(ratios, changes)])
        self.assertEqual((scattered["pearson_ln_length_ratio_change"], scattered["change_at_equal_length"]), (round(statistics.correlation(ratios, changes), 4), round(statistics.linear_regression(ratios, changes).intercept, 6)))
        # A report without a word counts as one word, so its logarithm is stated.
        self.assertEqual(results.length_control([row(0, 10, 0.5), row(10, 0, -0.5), row(10, 10, 0.0)])["pearson_ln_length_ratio_change"], 1.0)


class AgreementTests(ResultCase):
    def test_the_agreement_with_a_reference_judge_and_the_regrade_against_its_recorded_score(self):
        _, output = self.batch({("draco", "d-0"): (5, *stated("d-0", "++++-")), ("draco", "d-1"): (5, *stated("d-1", "++-")), ("researchrubrics", "r-0"): (0, *stated("r-0", "---"))})
        haiku = reference(self.root / "references", "haiku", {"d-0": [True, False, True, True, True], "d-1": [True, True, True], "r-0": [True, False, True]})
        # The second reference states a verdict that it could not parse for the second criterion of d-0, and no record for the last one.
        gemini = reference(self.root / "references", "gemini", {"d-0": [True, PARSE_FAILURE, False, True, None], "r-1": [True, True]})
        measured = results.agreement_batch(self.score(output), {"draco": {"haiku": haiku, "gemini": gemini}, "researchrubrics": {"haiku": haiku}}, results.tasks_of(output, self.manifest, self.cache))
        self.assertEqual((measured["judge"], measured["tolerance"], measured["batch"]), ({name: judges.record_of("stub", REGISTRY)[name] for name in results.JUDGE}, results.REGRADE_TOLERANCE, str(output)))
        # The two references of DRACO agree on the three criteria for which the two state a verdict.
        pair = measured["benchmarks"]["draco"]["reference_pairs"]
        self.assertEqual(len(pair), 1)
        # The scores of the two references on the task of the two: 0.6 for the two, by different verdicts. The recorded
        # score of the second counts its record of the parse failure and its criterion without a record as not met.
        self.assertEqual({name: pair[0][name] for name in ("first", "second", "tasks", "criteria", "same", "agreement", "kappa", "first_met", "second_met")}, {"first": "haiku", "second": "gemini", "tasks": 1, "criteria": 3, "same": 2, "agreement": 0.6667, "kappa": 0.0, "first_met": 3, "second_met": 2})
        self.assertEqual((pair[0]["scores"]["tasks"], pair[0]["scores"]["first"]["score"], pair[0]["scores"]["second"]["score"], pair[0]["scores"]["difference"]), (1, 0.6, 0.6, 0.0))
        self.assertEqual(measured["benchmarks"]["researchrubrics"]["reference_pairs"], [])
        first = measured["benchmarks"]["draco"]["references"]["haiku"]
        # Agreement with the first reference on the eight criteria of the two DRACO tasks that it scored.
        self.assertEqual({name: first[name] for name in results.AGREEMENT} | {"tasks": 2}, {"tasks": 2, "criteria": 8, "same": 5, "judge_met": 6, "reference_met": 7, "both_met": 5, "both_not_met": 0, "judge_met_only": 1, "reference_met_only": 2, "reference_without_verdict": 0})
        self.assertEqual((first["agreement"], first["kappa"]), (0.625, -0.2))
        self.assertEqual([(task["id"], task["agreement"], task["kappa"]) for task in first["per_task"]], [("d-0", 0.6, -0.25), ("d-1", round(2 * THIRD, 4), 0.0)])
        regrade = first["regrade"]
        self.assertEqual((regrade["metric"], regrade["tolerance"], regrade["tasks"]), ("normalized", 0.03, {"judge_graded": 2, "compared": 2, "judge_not_graded": [], "reference_without_a_verdict": []}))
        # The judge states 0.6 on d-0 and 2/3 on d-1. The recorded score of the reference is 0.6 and 1.0.
        self.assertEqual((round(regrade["judge"]["score"], 6), round(regrade["recorded"]["score"], 6), regrade["difference"]), (round((0.6 + 2 * THIRD) / 2, 6), 0.8, round((0.6 + 2 * THIRD) / 2 - 0.8, 6)))
        self.assertEqual((regrade["within_tolerance"], regrade["pass_rate_difference"], (regrade["judge_higher"], regrade["judge_lower"], regrade["same"])), (False, round((0.6 + 2 * THIRD) / 2 - 0.8, 6), (0, 1, 1)))
        self.assertEqual({name: tuple(round(member[key], 6) for key in ("judge", "recorded", "difference")) for name, member in regrade["sections"].items()}, {"breadth-and-depth-of-analysis": (round(0.5, 6), round(THIRD, 6), round(0.5 - THIRD, 6)), "citation-quality": (0.0, 0.0, 0.0), "factual-accuracy": (1.0, 1.0, 0.0), "presentation-quality": (0.0, 1.0, -1.0)})
        self.assertEqual([(task["id"], task["judge"], task["recorded"], task["change"]) for task in regrade["per_task"]], [("d-0", 0.6, 0.6, 0.0), ("d-1", 2 * THIRD, 1.0, round(2 * THIRD - 1.0, 6))])
        # The reference states a verdict for each criterion of the two tasks, so the regrade on its verdicts is the same.
        self.assertEqual((regrade["on_verdicts"]["tasks"], regrade["on_verdicts"]["difference"]), (2, regrade["difference"]))
        # Agreement with the second reference: a record of a parse failure and a criterion without a record stay out.
        second = measured["benchmarks"]["draco"]["references"]["gemini"]
        self.assertEqual({name: second[name] for name in results.AGREEMENT} | {"tasks": 1, "agreement": 0.6667, "kappa": 0.0}, {"tasks": 1, "criteria": 3, "same": 2, "judge_met": 3, "reference_met": 2, "both_met": 2, "both_not_met": 0, "judge_met_only": 1, "reference_met_only": 0, "reference_without_verdict": 1, "agreement": 0.6667, "kappa": 0.0})
        regrade = second["regrade"]
        # The recorded score counts the criterion of the parse failure and the criterion without a record as not met.
        self.assertEqual((regrade["tasks"]["compared"], regrade["judge"]["score"], regrade["recorded"]["score"], regrade["difference"], regrade["within_tolerance"], (regrade["judge_higher"], regrade["judge_lower"], regrade["same"])), (1, 0.6, 0.6, 0.0, True, (0, 0, 1)))
        self.assertEqual(regrade["tasks"]["reference_without_a_verdict"], [{"id": "d-0", "criteria": ["d-0:1", "d-0:4"]}])
        # No task has a verdict of the reference for each criterion, so the regrade on its verdicts states no difference.
        self.assertEqual((regrade["on_verdicts"]["tasks"], regrade["on_verdicts"]["difference"], regrade["on_verdicts"]["within_tolerance"]), (0, None, None))
        # A verdict file of a task of another benchmark stays out: the reference of DRACO reads the tasks of DRACO only.
        self.assertEqual(regrade["tasks"]["judge_not_graded"], [])
        # ResearchRubrics stays apart: one task, with a difference outside the tolerance.
        third = measured["benchmarks"]["researchrubrics"]["references"]["haiku"]
        self.assertEqual((third["agreement"], third["regrade"]["judge"]["score"], third["regrade"]["recorded"]["score"], third["regrade"]["difference"], third["regrade"]["within_tolerance"]), (round(THIRD, 4), 0.0, 0.9, -0.9, False))

    def test_the_tolerance_of_the_regrade_is_a_parameter_and_a_task_that_the_judge_did_not_grade_stays_out(self):
        _, output = self.batch({("draco", "d-0"): (5, *stated("d-0", "++++-")), ("draco", "d-1"): (5, *stated("d-1", "+--"))}, refuse={"d-1:1"})
        haiku = reference(self.root / "references", "haiku", {"d-0": [True, False, True, True, True], "d-1": [True, True, True]})
        # d-1 has a criterion without a verdict, so it takes part in no regrade.
        regrade = results.agreement_batch(self.score(output), {"draco": {"haiku": haiku}}, results.tasks_of(output, self.manifest, self.cache), tolerance=0.2)["benchmarks"]["draco"]["references"]["haiku"]["regrade"]
        self.assertEqual((regrade["tolerance"], regrade["tasks"]), (0.2, {"judge_graded": 1, "compared": 1, "judge_not_graded": ["d-1"], "reference_without_a_verdict": []}))
        self.assertEqual((regrade["difference"], regrade["within_tolerance"]), (0.0, True))
        # Without a reference on a benchmark, the measurement states no criterion and no difference.
        nowhere = results.agreement_batch(self.score(output), {"researchrubrics": {"haiku": self.root / "nowhere"}}, results.tasks_of(output, self.manifest, self.cache))["benchmarks"]["researchrubrics"]["references"]["haiku"]
        self.assertEqual((nowhere["tasks"], nowhere["agreement"], nowhere["regrade"]["difference"], nowhere["regrade"]["within_tolerance"]), (0, None, None, None))

    def test_the_lines_of_the_agreement_state_each_reference_apart(self):
        _, output = self.batch({("draco", "d-0"): (5, *stated("d-0", "++++-"))})
        haiku = reference(self.root / "references", "haiku", {"d-0": [True, False, True, True, True]})
        gemini = reference(self.root / "references", "gemini", {"d-0": [True, PARSE_FAILURE, False, True, None]})
        measured = results.agreement_batch(self.score(output), {"draco": {"haiku": haiku, "gemini": gemini}, "researchrubrics": {"haiku": haiku}}, results.tasks_of(output, self.manifest, self.cache))
        lines = results.agreement_lines(measured)
        regrade = "  Regrade against the recorded score on 1 task: normalized of the judge 0.6000, of the reference 0.6000, difference +0.0000 (within the tolerance 0.03). Pass rate 0.6000 against 0.6000 (+0.0000). Tasks where the judge states a higher score 0, a lower score 0, the same score 1."
        sections = "  Sections: breadth-and-depth-of-analysis 1.0000 against 0.6667 (+0.3333), citation-quality 0.0000 against 0.0000 (+0.0000), factual-accuracy 1.0000 against 1.0000 (+0.0000), presentation-quality 0.0000 against 1.0000 (-1.0000)."
        for text in (
            "Judge stub (stub). Scoring scoring-1. Batch " + str(output) + ".",
            "The tolerance of a regrade is 0.03.",
            "draco: reference haiku.",
            "  The references haiku and gemini agree on 0.6667 of 3 criteria (kappa 0.0000).",
            "  Their normalized on 1 task of the two is 0.6000 and 0.6000 (+0.0000).",
            "  Agreement on 5 criteria of 1 task: 0.6000. Kappa -0.2500. The judge states 4 criteria as met, the reference 4.",
            regrade,
            sections,
            "  Regrade on the verdicts of the reference on 1 task: normalized of the judge 0.6000, of the reference 0.6000, difference +0.0000 (within the tolerance 0.03). Pass rate 0.6000 against 0.6000 (+0.0000). Tasks where the judge states a higher score 0, a lower score 0, the same score 1.",
            "draco: reference gemini.",
            "  Agreement on 3 criteria of 1 task: 0.6667. Kappa 0.0000. The judge states 3 criteria as met, the reference 2.",
            "  The reference states no verdict for 2 criteria of d-0.",
            "  Regrade on the verdicts of the reference: no task that the two judges scored.",
            "researchrubrics: reference haiku.",
            "  Agreement on 0 criteria of 0 tasks: none. Kappa none. The judge states 0 criteria as met, the reference 0.",
            "  Regrade against the recorded score: no task that the two judges scored.",
        ):
            self.assertIn(text, lines)


class CommandTests(ResultCase):
    def test_the_command_judge_grades_a_directory_of_stored_reports_into_a_new_batch(self):
        root = self.root / "reports"
        (root / "draco").mkdir(parents=True)
        (root / "draco" / "d-0.md").write_text(report(0, *stated("d-0", "++++-")), encoding="utf-8")
        default = self.root / "default"
        with mock.patch.object(stored, "JUDGED_OUTPUT", default), contextlib.redirect_stdout(io.StringIO()) as printed:
            code = cli.main(["judge", "--reports", str(root), "--build", "test-build", "--judge", "stub", "--pilot", "--writer-label", "glm-5.1", "--name", "upstream-single-agent", "--retrieval", "Legacy harness, April 2026", "--condition", "judge=repeat,1", "--limit", "1", *self.task_options()])
        # The exit status is 0 when each task of the batch is graded.
        self.assertEqual((code, len(self.cli_judge.calls)), (0, 5))
        # Without `--output`, the batch gets a new directory under the default path, with the identifier of the batch.
        (output,) = default.iterdir()
        run = read(output / batch.RUN_FILE)
        self.assertEqual(
            (run["batch_id"], run["kind"], run["writer_label"], run["writer_family"], run["system"]["name"], run["retrieval"], run["conditions"], run["budget_usd"], run["judge"]["name"], run["tasks"]),
            (output.name, "stored", "glm-5.1", "glm", "upstream-single-agent", {"conditions": "Legacy harness, April 2026"}, {"judge": "repeat,1"}, batch.GRADING_ALLOWANCE_USD, "stub", [{"benchmark": "draco", "id": "d-0", "row": 0}]),
        )
        self.assertIn(f"Output: {output}", printed.getvalue())
        self.assertIn("Grading: 1 graded, 0 incomplete {}, 0 without a report.", printed.getvalue())
        self.assertIn("Unfinished work: none.", printed.getvalue())
        # A task of the manifest without a stored report is unfinished work, so the exit status is 1.
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            code = cli.main(["judge", "--reports", str(root), "--build", "test-build", "--judge", "stub", "--pilot", "--writer-label", "glm-5.1", "--output", str(self.root / "second"), "--limit", "2", *self.task_options()])
        self.assertEqual((code, printed.getvalue().count("holds no report.")), (1, 1))
        self.assertIn("draco:d-1: research not_admitted (no_stored_report).", printed.getvalue())
        # The command exits with 1 when the grading of a task is incomplete.
        (root / "draco" / "d-1.md").write_text(report(0, *stated("d-1", "+++")), encoding="utf-8")
        self.cli_judge = Marked(refuse={"d-1:0"})
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            code = cli.main(["judge", "--reports", str(root), "--build", "test-build", "--judge", "stub", "--pilot", "--writer-label", "glm-5.1", "--output", str(self.root / "third"), "--limit", "2", *self.task_options()])
        self.assertEqual((code, [(result["id"], result["grading"]["status"], result["grading"]["reason"]) for result in read(self.root / "third" / batch.TASKS_FILE)]), (1, [("d-0", "graded", None), ("d-1", "incomplete", "error")]))
        self.assertIn("draco:d-1: grading incomplete (error).", printed.getvalue())

    def test_the_command_judge_grades_the_reports_of_a_batch_in_its_directory(self):
        _, output = self.batch({("draco", "d-0"): (5, *stated("d-0", "++++-")), ("draco", "d-1"): (0, *stated("d-1", "++-"))}, limit=2)
        # Each verdict is good for the report, the rubric and the judge, so the call makes none.
        with mock.patch.object(grading, "grade_batch", wraps=grading.grade_batch) as graded:
            self.assertEqual((self.quietly("judge", "--batch", str(output), "--judge", "stub", "--pilot", "--limit", "2", *self.task_options()), self.cli_judge.calls), (0, []))
        self.assertEqual([result["grading"]["judged"] for result in graded.call_args.args[4]], [5, 3])
        # The options of `--reports` go with `--reports` only: the record of the batch states them.
        with contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            self.quietly("judge", "--batch", str(output), "--judge", "stub", "--pilot", "--writer-label", "glm-5.1", *self.task_options())
        self.assertEqual((stopped.exception.code, printed_error.getvalue()), (1, "judge: --writer-label go with --reports. The record of the batch states them.\n"))
        # A report directory and a batch are apart.
        with contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            self.quietly("judge", "--reports", str(output), "--batch", str(output), "--judge", "stub", "--pilot", *self.task_options())
        self.assertEqual(stopped.exception.code, 2)

    def test_the_use_of_a_judge_states_that_it_is_a_pilot_until_the_human_check(self):
        root = self.root / "reports"
        (root / "draco").mkdir(parents=True)
        (root / "draco" / "d-0.md").write_text(report(0), encoding="utf-8")
        pending = REGISTRY["human_check"]["status"] != "passed"
        with contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            self.quietly("judge", "--reports", str(root), "--build", "test-build", "--judge", "stub", *self.task_options())
        self.assertEqual(stopped.exception.code, 1)
        # Without `--pilot`, the routine use waits for the human check of T045. With a check that passed, the command grades.
        self.assertEqual("--pilot" in printed_error.getvalue(), pending)
        self.assertEqual(len(self.cli_judge.calls), 0 if pending else 5)
        # `--pilot` goes with `--judge`.
        for line in (
            ["bench", "--api", "http://127.0.0.1:1", "--retrieval", RETRIEVAL, *self.task_options()],
            ["bench-legacy", "--task-reserve-usd", "0.35", "--retrieval", RETRIEVAL, "--command", '["true"]', *self.task_options()],
        ):
            with self.subTest(command=line[0]), contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
                self.quietly(*line, "--pilot")
            self.assertEqual((stopped.exception.code, printed_error.getvalue()), (1, f"{line[0]}: --pilot goes with --judge. It states that the use of the judge is a measurement of a pilot.\n"))
        # An unknown judge is an error before any call and before the output directory.
        with contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            self.quietly("judge", "--reports", str(root), "--build", "test-build", "--judge", "mystery", "--pilot", "--output", str(self.root / "none"), *self.task_options())
        self.assertEqual((stopped.exception.code, self.cli_judge.calls, (self.root / "none").exists()), (1, [], False))
        self.assertRegex(printed_error.getvalue(), r"judge: The configuration .* has no judge 'mystery'\. It has: ")

    def test_the_benchmark_commands_grade_the_stored_reports_only_with_a_judge_and_a_pilot(self):
        stub = ApiStub(delay=0.01, writer_label="qwen-3.8-27b")
        self.addCleanup(stub.close)
        output = self.root / "http"
        line = ["bench", "--api", stub.origin, "--retrieval", RETRIEVAL, "--build", "test-build", "--poll-interval-s", "0.02", "--output", str(output), *self.task_options()]
        pending = REGISTRY["human_check"]["status"] != "passed"
        with contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            self.quietly(*line, "--judge", "stub")
        self.assertEqual((stopped.exception.code, len(stub.creates()), output.exists()), (1, 0, False))
        self.assertEqual("--pilot" in printed_error.getvalue(), pending)
        if pending:
            self.assertEqual(self.cli_judge.calls, [])
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            code = cli.main([*line, "--judge", "stub", "--pilot"])
        self.assertEqual((code, len(self.cli_judge.calls)), (0, 13 if pending else 26))
        # The grading stage makes no request to the API of the research runs.
        self.assertEqual(len(stub.creates()), 4)
        self.assertIn("Grading: 4 graded, 0 incomplete {}, 0 without a report.", printed.getvalue())
        run = read(output / batch.RUN_FILE)
        self.assertEqual((run["judge"], run["writer_label"], run["writer_family"]), (grading.describe(self.cli_judge), "qwen-3.8-27b", "qwen"))
        # The command of the legacy baseline gives its judge to the batch in the same way.
        with mock.patch.object(cli.legacy, "legacy_batch", return_value={"ok": True}) as legacy_batch, contextlib.redirect_stdout(io.StringIO()):
            code = self.quietly("bench-legacy", "--task-reserve-usd", "0.35", "--retrieval", RETRIEVAL, "--command", '["true"]', "--judge", "stub", "--pilot", "--output", str(self.root / "legacy"), *self.task_options())
        self.assertEqual((code, legacy_batch.call_args.kwargs["judge"] is self.cli_judge, legacy_batch.call_args.kwargs["batch_id"]), (0, True, None))
        # The mode `sota` needs the label of the writer, because a comparison needs the family of that writer.
        line[line.index("--output") + 1] = str(self.root / "none")
        with contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            self.quietly(*line, "--writer-mode", "sota", "--judge", "stub", "--pilot")
        self.assertEqual((stopped.exception.code, (self.root / "none").exists()), (1, False))
        self.assertIn("bench: --writer-mode sota needs --sota-writer-label", printed_error.getvalue())

    def test_the_commands_score_report_and_agreement_read_a_batch_and_write_their_result(self):
        self.batch(CompareTests.BASELINE)
        self.batch(CompareTests.CANDIDATE)
        self.batch(CompareTests.CANDIDATE, **SOTA)
        scores = [self.root / f"scores-{index}.json" for index in range(3)]
        for source, target in zip(self.made, scores):
            self.assertEqual(self.quietly("score", "--batch", str(source), "--output", str(target), *self.task_options()), None)
        self.assertEqual([read(target)["benchmarks"]["draco"]["tasks"]["graded"] for target in scores], [2, 2, 2])
        # `score` names the judge of the record of the batch. The task options must give the tasks of that batch.
        with contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            self.quietly("score", "--batch", str(self.made[0]), "--limit", "1", "--output", str(self.root / "limited.json"), *self.task_options())
        self.assertEqual((stopped.exception.code, (self.root / "limited.json").exists()), (1, False))
        self.assertIn("score: " + str(self.manifest) + " with --limit 1 does not give the tasks of the batch batch-0. Pass the manifest and the limit of that batch.", printed_error.getvalue())
        self.assertEqual(read(scores[2])["side"]["writer_family"], "stub")
        compared = self.root / "comparison.json"
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            code = cli.main(["report", "--baseline", str(scores[0]), "--candidate", str(scores[1]), "--output", str(compared)])
        self.assertEqual((code, read(compared)["benchmarks"]["draco"]["scores"]["wins"]), (None, 2))
        self.assertIn("  normalized: 0.4667 -> 0.9000 (+0.4333). Wins 2, losses 0, ties 0. Pass rate: 0.4667 -> 0.9000 (+0.4333).", printed.getvalue().splitlines())
        # A SOTA writer of the family of the judge: the comparison refuses, or it states that it is not of another family.
        with contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            self.quietly("report", "--baseline", str(scores[0]), "--candidate", str(scores[2]), "--output", str(self.root / "refused.json"))
        self.assertEqual((stopped.exception.code, (self.root / "refused.json").exists()), (1, False))
        self.assertIn("report: The judge stub is of the family stub, and that is the family of the SOTA writer of the candidate side.", printed_error.getvalue())
        self.quietly("report", "--baseline", str(scores[0]), "--candidate", str(scores[2]), "--allow-same-family", "--output", str(compared))
        self.assertEqual(read(compared)["cross_family"]["ok"], False)
        # The agreement of the judge of the candidate with a reference judge: the regrade is outside the tolerance of three points.
        haiku = reference(self.root / "references", "haiku", {"d-0": [True, False, True, True, True]})
        agreement = self.root / "agreement.json"
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            code = cli.main(["agreement", "--batch", str(self.made[1]), "--reference", f"draco=haiku={haiku}", "--output", str(agreement), *self.task_options()])
        measured = read(agreement)["benchmarks"]["draco"]["references"]["haiku"]
        self.assertEqual((code, measured["regrade"]["difference"], measured["regrade"]["within_tolerance"], measured["agreement"]), (None, 0.2, False, 0.8))
        self.assertIn("  Regrade against the recorded score on 1 task: normalized of the judge 0.8000, of the reference 0.6000, difference +0.2000 (outside the tolerance 0.03). Pass rate 0.8000 against 0.6000 (+0.2000). Tasks where the judge states a higher score 1, a lower score 0, the same score 0.", printed.getvalue())
        # The tolerance is an option, and the parser states its default.
        parser = cli.build_parser()
        self.assertEqual(parser.parse_args(["agreement", "--batch", "b", "--reference", "draco=x=y", "--output", "agreement.json"]).tolerance, 0.03)
        with contextlib.redirect_stdout(io.StringIO()):
            self.quietly("agreement", "--batch", str(self.made[1]), "--judge", "stub", "--reference", f"draco=haiku={haiku}", "--tolerance", "0.25", "--output", str(agreement), *self.task_options())
        self.assertEqual(read(agreement)["benchmarks"]["draco"]["references"]["haiku"]["regrade"]["within_tolerance"], True)
        # A reference needs a benchmark, a name and a directory. The error names the command.
        for value in ("haiku=/nowhere", "draco=haiku", "videos=haiku=/nowhere"):
            with self.subTest(value=value), contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
                self.quietly("agreement", "--batch", str(self.made[1]), "--reference", value, "--output", str(agreement), *self.task_options())
            self.assertEqual(stopped.exception.code, 1)
            self.assertIn(f"agreement: {value!r} is not a reference of the form BENCHMARK=NAME=DIR, with a benchmark of draco, researchrubrics.", printed_error.getvalue())
