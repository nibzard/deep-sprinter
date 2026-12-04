"""A small dataset with its manifest for the tests of the benchmark runner, and the watchdog of a batch in a test.

The rows have the shape that `eval/harness/datasets.py` reads for the two benchmarks. Each row has one prompt and
its criteria. The text of a criterion is `Report of <the prompt> is complete (<index>).`
"""

from concurrent.futures import ThreadPoolExecutor
import contextlib
import hashlib
import json
import os
from pathlib import Path
import signal
import threading
import time
from unittest import mock

from eval.harness import batch
from eval.harness.budget import Admission, BatchBudget

UPSTREAM_COMMIT = "6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840"
INTERRUPT_GAP_SECONDS = 0.3
""" The time between two interrupts in the tests of an interrupt that comes again. """


class BatchWatchdog:
    """
    Stops each batch that starts in the test after `LIMIT_SECONDS`. A defect of the batch can make a test wait
    forever. The watchdog stops the batch as an interrupt does, because each part of the batch reacts to that reason.
    The results then state the detail of the watchdog, and the test fails on its assertion.
    """

    LIMIT_SECONDS = 30

    def __init__(self):
        self.batches = []
        batches = self.batches

        class Watched(batch.Stopped):
            def __init__(self):
                super().__init__()
                batches.append(self)

        self._patch = mock.patch.object(batch, "Stopped", Watched)

    def install(self, test_case):
        """ Starts the watchdog for one test case. It ends with the test. """
        self.__enter__()
        test_case.addCleanup(self.__exit__, None, None, None)

    def __enter__(self):
        self._patch.start()
        self._timer = threading.Timer(self.LIMIT_SECONDS, self._fire)
        self._timer.daemon = True
        self._timer.start()
        return self

    def __exit__(self, *_):
        self._timer.cancel()
        self._patch.stop()

    def _fire(self):
        for stop in self.batches:
            stop.stop("interrupted", f"The watchdog of the test stopped the batch: it did not end in {self.LIMIT_SECONDS} seconds.")


def criterion_of(prompt: str, index: int = 0) -> str:
    return f"Report of {prompt} is complete ({index})."


def rows_of(benchmark: str, prompts, criteria: int) -> list[str]:
    """ One JSON line for each prompt, in the shape of `benchmark`, with `criteria` criteria. """
    rows = []
    for row, prompt in enumerate(prompts):
        if benchmark == "draco":
            members = [{"requirement": criterion_of(prompt, index), "weight": 1.0} for index in range(criteria)]
            answer = {"sections": [{"id": "s1", "title": "Answer", "criteria": members}]}
            rows.append(json.dumps({"id": f"d-{row}", "problem": prompt, "answer": json.dumps(answer), "domain": "engineering"}))
        else:
            rubrics = [{"criterion": criterion_of(prompt, index), "weight": 1.0, "axis": "accuracy"} for index in range(criteria)]
            rows.append(json.dumps({"sample_id": f"r-{row}", "prompt": prompt, "rubrics": rubrics, "domain": "science"}))
    return rows


def dataset_of(root, draco, researchrubrics=(), *, criteria: int = 1, upstream_commit: str = UPSTREAM_COMMIT) -> tuple[Path, Path]:
    """
    Writes the two pinned files and a manifest for the prompts of `draco` and `researchrubrics`. Each task has
    `criteria` criteria. The tasks of the manifest are those of DRACO, then those of ResearchRubrics. The result is
    the manifest and its cache directory.
    """
    root = Path(root)
    cache = root / "cache"
    pins = {}
    for benchmark, prompts in (("draco", draco), ("researchrubrics", researchrubrics)):
        if not prompts:
            continue
        lines = rows_of(benchmark, prompts, criteria)
        data = ("\n".join(lines) + "\n").encode("utf-8") if lines else b""
        # The path is that of `datasets.cached_path` for the pin below.
        path = cache / "stub__bench" / "r1" / f"{benchmark}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        pins[benchmark] = {
            "publisher": "stub/bench",
            "revision": "r1",
            "file": f"{benchmark}.jsonl",
            "sha256": hashlib.sha256(data).hexdigest(),
            "tasks": [{"id": f"{'d' if benchmark == 'draco' else 'r'}-{row}", "row": row} for row in range(len(prompts))],
        }
    manifest = root / "manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "version": 1,
                "subset": "development",
                "upstream_commit": upstream_commit,
                "legacy_report_path": "eval/responses/{benchmark}/{task_id}.md",
                "benchmarks": pins,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    return manifest, cache


@contextlib.contextmanager
def interrupts(count: int, in_flight, *, gap: float = INTERRUPT_GAP_SECONDS):
    """
    Sends `count` interrupts to the process, `gap` seconds apart, as Ctrl-C does (`SIGINT`). The first comes when
    `in_flight()` is true, and 0.1 seconds later. A batch that runs in the block has the handler of an interrupt
    (`batch.one_interrupt`): the first interrupt raises `KeyboardInterrupt` in the main thread of the batch, and the
    batch gives no effect to the others. The signal has no effect when no batch of the block runs.
    """

    def later():
        deadline = time.monotonic() + 60
        while not in_flight() and time.monotonic() < deadline and not disarmed.is_set():
            time.sleep(0.01)
        # Each task reached its observation loop, and each call of the judge is in flight.
        if disarmed.wait(0.1):
            return
        for number in range(count):
            os.kill(os.getpid(), signal.SIGINT)
            if disarmed.wait(gap):
                return

    disarmed = threading.Event()
    previous = signal.signal(signal.SIGINT, lambda signum, frame: None)
    armed = threading.Thread(target=later, daemon=True)
    armed.start()
    try:
        yield
    finally:
        # The thread is done before the earlier handler of the signal is back.
        disarmed.set()
        armed.join(60)
        signal.signal(signal.SIGINT, previous)


@contextlib.contextmanager
def interrupts_at(*points):
    """
    Sends one interrupt (`SIGINT`) when a batch that an interrupt stopped comes to each place of `points`, the first
    time it comes there after its stop: `stop` when the batch stops, `abandon` when the budget charges the reservations
    that did not end, `pool` when a pool of threads stops, and `write` when the file of the summary replaces the
    earlier file. `stop` is in `points`: the other places count only after it. The block gets the list of the places
    where the interrupt came.
    """
    places = []

    def at(place, call):
        def struck(*arguments, **keywords):
            if place in points and place not in places and (place == "stop" or "stop" in places):
                places.append(place)
                os.kill(os.getpid(), signal.SIGINT)
            return call(*arguments, **keywords)

        return struck

    replace = os.replace

    def writing(source, destination):
        if Path(destination).name == batch.SUMMARY_FILE:
            return at("write", replace)(source, destination)
        return replace(source, destination)

    with (
        mock.patch.object(batch.Stopped, "stop", at("stop", batch.Stopped.stop)),
        mock.patch.object(BatchBudget, "abandon_reserved", at("abandon", BatchBudget.abandon_reserved)),
        mock.patch.object(ThreadPoolExecutor, "shutdown", at("pool", ThreadPoolExecutor.shutdown)),
        mock.patch.object(batch.os, "replace", writing),
    ):
        yield places


@contextlib.contextmanager
def stop_wakes(wake):
    """ Each batch that starts in the block calls `wake()` when it stops. """
    stopped = batch.Stopped

    class Waking(stopped):
        def __init__(self):
            super().__init__()
            self.add_waker(wake)

    with mock.patch.object(batch, "Stopped", Waking):
        yield


def files_agree(output) -> dict:
    """
    Reads `tasks.json`, `budget.json` and `summary.json` of the batch in `output`. The result states the status, the
    reason and the spend of each task in each stage, the unfinished work and the budget, so that a test can compare
    two batches. The function raises `AssertionError` when the three files do not state the same spend and the same
    unfinished work, when the budget charges a task more than one time, or when a reservation is in flight.
    """
    output = Path(output)
    summary = batch.read_json(output / batch.SUMMARY_FILE)
    results = batch.read_json(output / batch.TASKS_FILE)
    budget = batch.read_json(output / batch.BUDGET_FILE)
    attempted = [result for result in results if result["status"] != batch.NOT_ADMITTED]
    research = {name: round(sum(result["spend"][name] or 0.0 for result in attempted if result["spend"] is not None), 6) for name in ("known_usd", "unknown_usd")}
    gradings = [result["grading"] for result in results if result["grading"] is not None]
    grading = {name: round(sum(item[name] or 0.0 for item in gradings), 6) for name in ("known_usd", "unknown_usd")}
    checks = {
        "a task ended without a result": not summary["research"]["spend"]["tasks_without_a_result"],
        "the budget of summary.json is not that of budget.json": summary["budget"] == budget,
        "the unfinished work of summary.json is not that of tasks.json": summary["unfinished"] == [entry for result in results for entry in batch.unfinished_of(result)],
        "the research spend of summary.json is not that of tasks.json": {name: summary["research"]["spend"][name] for name in research} == research,
        "the grading spend of summary.json is not that of tasks.json": summary["grading"]["spend_usd"] == grading,
        "the budget is not the sum of the charges of the tasks": round(budget["spent_usd"], 6) == round(sum(research.values()) + sum(grading.values()), 6),
        "a reservation is in flight": budget["reserved_usd"] == 0.0,
        "the available budget is not the limit without the charges": round(budget["limit_usd"] - budget["spent_usd"] - budget["reserved_usd"], 6) == budget["available_usd"],
    }
    failed = [name for name, holds in checks.items() if not holds]
    assert not failed, "The files of the batch do not agree: " + "; ".join(failed) + "."
    return {
        "tasks": [
            (
                result["id"],
                result["status"],
                result["reason"],
                result["detail"],
                result["spend"],
                result["report"] is not None,
                None
                if result["grading"] is None
                else {name: result["grading"][name] for name in ("status", "reason", "detail", "criteria", "judged", "known_usd", "unknown_usd")},
            )
            for result in results
        ],
        "unfinished": summary["unfinished"],
        "research_spend": research,
        "grading_spend": grading,
        "budget": budget,
    }


def pool_threads() -> list[str]:
    """ The threads of a pool that are alive. No task of a batch is alive when the list is empty after the batch. """
    return [thread.name for thread in threading.enumerate() if thread.name.startswith("ThreadPoolExecutor")]


class Reservations:
    """
    The reservations that the batches of a test admit, and the calls that end them. A call that ends a reservation
    comes one time for each reservation: a call that comes after the end changes nothing.

    Use the object in a `with` block. `assert_ended()` checks the batches that ended since the last call.
    """

    def __init__(self):
        self.admitted: list[str] = []
        self.calls: dict[str, int] = {}
        self.ended: list[str] = []

    def __enter__(self):
        admit, settle, release = BatchBudget.admit, Admission.settle, Admission.release

        def admitting(budget, amount_usd, stage, label):
            admission = admit(budget, amount_usd, stage, label)
            if admission is not None:
                self.admitted.append(label)
            return admission

        def ending(call):
            def ended(admission, *arguments, **keywords):
                self.calls[admission.label] = self.calls.get(admission.label, 0) + 1
                if not admission.ended:
                    self.ended.append(admission.label)
                return call(admission, *arguments, **keywords)

            return ended

        self._patches = [
            mock.patch.object(BatchBudget, "admit", admitting),
            mock.patch.object(Admission, "settle", ending(settle)),
            mock.patch.object(Admission, "release", ending(release)),
        ]
        for patch in self._patches:
            patch.start()
        return self

    def __exit__(self, *exception):
        for patch in reversed(self._patches):
            patch.stop()

    def assert_ended(self) -> None:
        """ Each reservation that a batch admitted since the last call ended, and one call ended each of them. """
        assert sorted(self.ended) == sorted(self.admitted), f"The reservations that ended {sorted(self.ended)} are not those that the batches admitted {sorted(self.admitted)}."
        assert all(count == 1 for count in self.calls.values()), f"The calls that ended each reservation came more than one time: {self.calls}."
        self.admitted, self.ended, self.calls = [], [], {}
