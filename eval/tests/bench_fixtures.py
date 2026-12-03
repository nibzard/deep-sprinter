"""A small dataset with its manifest for the tests of the benchmark runner, the watchdog of a batch in a test, and the
context that keeps the directory of a test outside each Git work tree.

The rows have the shape that `eval/harness/datasets.py` reads for the two benchmarks. Each row has one prompt and
its criteria. The text of a criterion is `Report of <the prompt> is complete (<index>).`
"""

import contextlib
import hashlib
import json
import os
from pathlib import Path
import threading
from unittest import mock

from eval.harness import batch

UPSTREAM_COMMIT = "6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840"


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


@contextlib.contextmanager
def outside_each_work_tree(root):
    """
    A context in which Git does not search above `root` for a work tree (`GIT_CEILING_DIRECTORIES`). Git searches the
    parent directories of a directory for `.git`, so the directory of a test is in the work tree of another repository
    when `TMPDIR` is, and `batch.git_head` gives the commit of that repository there.
    """
    with mock.patch.dict(os.environ, {"GIT_CEILING_DIRECTORIES": str(Path(root).parent)}):
        yield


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
