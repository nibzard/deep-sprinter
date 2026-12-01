"""The manifests of the evaluation: the development tasks, and the rule that selects the held-out tasks.

Both manifests are files of version 1 in `eval/manifests/`. A manifest pins, for each benchmark, the publisher, the
revision, the file and the SHA-256 digest of the dataset, and it names tasks by their identifier and their zero-based
row in the pinned file.

The held-out set comes from a rule that reads identifiers and domain names only. It reads no score, so the selection
does not depend on how the system performs:

1. Exclude each identifier of the development manifest.
2. Group the tasks of each benchmark by their domain. Trim the name and fold its case.
3. Rank the groups, and rank the tasks of each group, by the SHA-256 digest of `seed:benchmark:kind:value`. The kind is
   `stratum` for a group name and `task` for an identifier. A tie goes to the smaller value.
4. Take one task from each group in the rank order of the groups. Skip a group with no task left, and stop when the
   benchmark has its count. So no group has two tasks before each group has one.
"""

import hashlib
import json
from itertools import zip_longest
from pathlib import Path

from . import datasets

SEED = "deep-sprinter-release-v1"
STRATUM = "domain"
HELD_OUT_COUNTS = {"draco": 12, "researchrubrics": 8}


def read_manifest(path, subset: str) -> tuple[dict, bytes]:
    """ A manifest of version 1 with the subset `subset`, and the bytes of its file. """
    data = Path(path).read_bytes()
    manifest = json.loads(data)
    if not isinstance(manifest, dict) or manifest.get("version") != 1 or manifest.get("subset") != subset:
        raise ValueError(f"{path} must be a version 1 manifest of the subset {subset!r}.")
    return manifest, data


def rank(benchmark: str, kind: str, value: str) -> tuple[bytes, str]:
    """ The sort key of a group name or of a task identifier. """
    digest = hashlib.sha256(f"{SEED}:{benchmark}:{kind}:{value}".encode()).digest()
    return digest, value


def select_from(benchmark: str, tasks: list[datasets.Task], excluded: set[str]) -> list[dict]:
    """ The held-out tasks of one benchmark, in the order in which the rule takes them. """
    groups: dict[str, list[dict]] = {}
    seen: set[str] = set()
    for task in tasks:
        if task.id in seen:
            raise ValueError(f"{benchmark} row {task.row} repeats the identifier {task.id}.")
        seen.add(task.id)
        if task.id in excluded:
            continue
        stratum = task.fields.get(STRATUM, "").strip()
        if not stratum:
            raise ValueError(f"{benchmark} row {task.row} has no {STRATUM}.")
        groups.setdefault(stratum.casefold(), []).append({"id": task.id, "row": task.row, "stratum": stratum})

    buckets = [
        sorted(groups[name], key=lambda task: rank(benchmark, "task", task["id"]))
        for name in sorted(groups, key=lambda name: rank(benchmark, "stratum", name))
    ]
    count = HELD_OUT_COUNTS[benchmark]
    selected = [task for turn in zip_longest(*buckets) for task in turn if task is not None][:count]
    if len(selected) != count:
        raise ValueError(f"{benchmark} needs {count} tasks outside the development set, and it has {len(selected)}.")
    return selected


def select_heldout(development, dataset_paths: dict[str, Path]) -> dict:
    """
    The held-out manifest. `development` is the path of the development manifest, and `dataset_paths` maps each
    benchmark to its pinned dataset file. Each file must match the digest that the development manifest pins. The
    result holds the digest of the development manifest, so that a reader sees which file gave the exclusions.
    """
    manifest, data = read_manifest(development, "development")
    pins = manifest["benchmarks"]
    excluded = {task["id"] for pin in pins.values() for task in pin["tasks"]}
    benchmarks = {}
    for benchmark in HELD_OUT_COUNTS:
        pin = pins[benchmark]
        rows = datasets.read_rows(dataset_paths[benchmark], pin["sha256"])
        tasks = datasets.load_tasks(benchmark, rows)
        # Each development entry must name a task of this file, or the exclusion leaves out a development task.
        datasets.select_tasks(tasks, pin, pin["tasks"])
        benchmarks[benchmark] = {
            **{name: value for name, value in pin.items() if name != "tasks"},
            "tasks": select_from(benchmark, tasks, excluded),
        }
    return {
        "version": 1,
        "subset": "held-out",
        "upstream_commit": manifest["upstream_commit"],
        "legacy_report_path": manifest["legacy_report_path"],
        "selection": {
            "version": 1,
            "seed": SEED,
            "stratum": STRATUM,
            "development_sha256": hashlib.sha256(data).hexdigest(),
        },
        "benchmarks": benchmarks,
    }
