"""The two benchmark datasets at the revisions that the manifests pin.

A pin names the publisher, the revision, the file and the SHA-256 digest of a dataset on the Hugging Face Hub. The
functions here download a pinned file into a cache outside the repository, check its digest, load the tasks with
their criteria, and select tasks by identifier. This module uses the standard library only.
"""

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import tempfile
import urllib.request

HUB = "https://huggingface.co/datasets"
BENCHMARKS = ("draco", "researchrubrics")
# Patterns of the links of pages that hold an answer to a task of these benchmarks: the reports that other agents
# wrote for the same tasks, and the datasets themselves. `batch.leaked_links_of` finds the ones that a report cites,
# and the README states the value that refuses them in the worker of the deployment.
ANSWER_PAGE_PATTERNS = (
    "Multi-Turn-Evaluation-of-DRAs",
    "steel-dev/atlas",
    "odere-pro/software-design-atlas",
    "datasets/MO-AXO/researchrubrics",
    "/evals/reports/",
)


@dataclass(frozen=True)
class Criterion:
    """One criterion of a task. The judge states whether a report meets it."""

    id: str
    text: str
    weight: float
    section: str


@dataclass(frozen=True)
class Task:
    """One prompt of a benchmark, with its criteria and its zero-based row in the dataset file."""

    benchmark: str
    id: str
    row: int
    prompt: str
    criteria: tuple[Criterion, ...]
    """ The fields of the row apart from the prompt and the criteria, such as the domain. """
    fields: dict


def dataset_url(pin: dict) -> str:
    """ The link of a pinned file. The Hub serves the file of that revision at this link. """
    return f"{HUB}/{pin['publisher']}/resolve/{pin['revision']}/{pin['file']}"


def cached_path(cache_dir, pin: dict) -> Path:
    """ The place of a pinned file in the cache. Files of other revisions and publishers stay apart. """
    return Path(cache_dir) / pin["publisher"].replace("/", "__") / pin["revision"] / pin["file"]


def check_digest(data: bytes, sha256: str, source) -> None:
    digest = hashlib.sha256(data).hexdigest()
    if digest != sha256:
        raise ValueError(
            f"{source} does not match the pinned SHA-256 digest. The pin is {sha256}, and the file has {digest}."
        )


def read_rows(path, sha256: str) -> list[dict]:
    """ The rows of a dataset file, after its digest matches the pin. Each row is one JSON object on one line. """
    data = Path(path).read_bytes()
    check_digest(data, sha256, path)
    rows = [json.loads(line) for line in data.splitlines() if line.strip()]
    if not rows or any(not isinstance(row, dict) for row in rows):
        raise ValueError(f"{path} must contain one JSON object per line.")
    return rows


def fetch_dataset(pin: dict, cache_dir, url: str | None = None) -> Path:
    """
    Returns the pinned file in `cache_dir`. When the cache does not have the file, this function downloads it and
    checks its digest before it stores the file under its name.
    """
    target = cached_path(cache_dir, pin)
    if target.is_file():
        check_digest(target.read_bytes(), pin["sha256"], target)
        return target
    link = url if url is not None else dataset_url(pin)
    with urllib.request.urlopen(link, timeout=60) as response:
        data = response.read()
    check_digest(data, pin["sha256"], link)
    target.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.", suffix=".part")
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
        os.replace(temporary, target)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise
    return target


def load_tasks(benchmark: str, rows: list[dict]) -> list[Task]:
    """ The tasks of the rows of one benchmark, in the order of the file. """
    if benchmark == "draco":
        return _load_draco(rows)
    if benchmark == "researchrubrics":
        return _load_researchrubrics(rows)
    raise ValueError(f"Unknown benchmark {benchmark!r}.")


def _load_draco(rows: list[dict]) -> list[Task]:
    """ DRACO: the field `answer` is a JSON text with sections, and each section has criteria with a weight. """
    tasks = []
    for row, entry in enumerate(rows):
        sections = json.loads(entry["answer"])["sections"]
        placed = [(section, criterion) for section in sections for criterion in section["criteria"]]
        criteria = tuple(
            Criterion(
                id=f"{entry['id']}:{index}",
                text=criterion["requirement"],
                weight=float(criterion["weight"]),
                section=section["id"],
            )
            for index, (section, criterion) in enumerate(placed)
        )
        tasks.append(Task("draco", entry["id"], row, entry["problem"], criteria, {"domain": entry.get("domain", "")}))
    return tasks


def _load_researchrubrics(rows: list[dict]) -> list[Task]:
    """ ResearchRubrics: the field `rubrics` is a list, and each rubric has a criterion text, a weight and an axis. """
    tasks = []
    for row, entry in enumerate(rows):
        criteria = tuple(
            Criterion(
                id=f"{entry['sample_id']}:{index}",
                text=rubric["criterion"],
                weight=float(rubric["weight"]),
                section=rubric["axis"],
            )
            for index, rubric in enumerate(entry["rubrics"])
        )
        fields = {name: entry.get(name, "") for name in ("domain", "conceptual_breadth", "logical_nesting", "exploration")}
        tasks.append(Task("researchrubrics", entry["sample_id"], row, entry["prompt"], criteria, fields))
    return tasks


def select_tasks(tasks: list[Task], pin: dict, entries: list[dict]) -> list[Task]:
    """
    The tasks that a manifest names, in the order of the manifest. Each entry of the manifest states the zero-based
    row of a task and its identifier. The task at that row must have that identifier.
    """
    selected = []
    for entry in entries:
        row = entry["row"]
        task = tasks[row] if isinstance(row, int) and 0 <= row < len(tasks) else None
        if task is None or task.id != entry["id"]:
            raise ValueError(
                f"Row {row} of {pin['publisher']} at revision {pin['revision']} is not the task {entry['id']}, "
                "or that row does not exist."
            )
        selected.append(task)
    return selected
