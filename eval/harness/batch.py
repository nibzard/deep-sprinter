"""The parts that the two research stages of a benchmark batch share: the output, the run record and the summary.

A batch has one output directory, and no two batches share it. It holds:

- `run.json`: the conditions of the batch. They are the build, the modes, the retrieval conditions, the limits, the
  system under test, the tasks and the budget.
- `tasks.json`: the result of each task that ended, in the order of the manifest.
- `budget.json`: the budget after the last task that ended.
- `summary.json`: the counts, the spend, the latency, the leaked pages and the unfinished work.
- `reports/BENCHMARK/TASK.md`: the report of a task. Its sidecars are `.usage.json` and `.progress.jsonl`.
- `verdicts/BENCHMARK/TASK.jsonl`: one record for each criterion that a judge graded.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time
import uuid

from . import datasets, manifests

EVAL = Path(__file__).resolve().parents[1]
MANIFESTS = EVAL / "manifests"
DEFAULT_CACHE = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "deep-sprinter" / "datasets"
DEFAULT_OUTPUT = EVAL / "out" / "bench"
""" The budget of a routine candidate run (spec.md §13.3). """
DEFAULT_BUDGET_USD = 6.0
""" What that budget leaves for grading and for the remaining charges. It is the budget of a batch that only grades. """
GRADING_ALLOWANCE_USD = 1.80

VERSION = 1
RUN_FILE = "run.json"
TASKS_FILE = "tasks.json"
BUDGET_FILE = "budget.json"
SUMMARY_FILE = "summary.json"
REPORTS = "reports"
VERDICTS = "verdicts"
""" The files of Looper at the root of a work tree: the backlog, its schema and the directory of its context. They are not a part of the build. """
NOT_BUILD = ("to-do.json", "to-do.schema.json", "to-do.json.context")

COMPLETED = "completed"
PARTIAL = "partial"
FAILED = "failed"
CANCELLED = "cancelled"
TIMED_OUT = "timed_out"
NOT_ADMITTED = "not_admitted"
RESEARCH_STATUSES = (COMPLETED, PARTIAL, FAILED, CANCELLED, TIMED_OUT, NOT_ADMITTED)
""" The statuses of a task that reached its end without the time limit of the runner. They have a measured latency. """
ENDED = (COMPLETED, PARTIAL, FAILED, CANCELLED)
GRADED = "graded"
INCOMPLETE = "incomplete"
NOT_GRADED = "not_graded"

INTERRUPTED_DETAIL = "The runner stopped the batch at an interrupt."

ANSWER_PAGE_LINKS = tuple(re.compile(pattern) for pattern in datasets.ANSWER_PAGE_PATTERNS)
REPORT_LINK = re.compile(r"<(https?://[^>\s]+)>")


def leaked_links_of(text) -> list[str]:
    """
    The links in the text of a report that lead to a page which holds an answer to a task of the benchmarks. Each
    link is stated once, in the order of the report.
    """
    return list(dict.fromkeys(link for link in REPORT_LINK.findall(text) if any(pattern.search(link) for pattern in ANSWER_PAGE_LINKS)))


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def new_batch_id() -> str:
    """ The identifier of a batch: the UTC time of its start and four hexadecimal digits. """
    return f"{datetime.now(timezone.utc):%Y%m%dT%H%M%SZ}-{uuid.uuid4().hex[:4]}"


def file_name(task_id: str) -> str:
    """ A task identifier as a file name. An identifier with a path separator is an error. """
    if not task_id or task_id.startswith(".") or any(character in task_id for character in "/\\\0"):
        raise ValueError(f"The identifier of a task is not a file name: {task_id!r}")
    return task_id


def git_head(directory) -> str | None:
    """ The commit of `HEAD` in a Git work tree. `None` when the directory is not one. """
    head = subprocess.run(["git", "-C", str(directory), "rev-parse", "HEAD"], capture_output=True, text=True, errors="replace")
    return head.stdout.strip() if head.returncode == 0 else None


def build_of(directory) -> dict | None:
    """
    The build of the work tree that holds `directory`: the commit of `HEAD`, and a digest of each change that is not
    committed. `directory` can be below the root of the work tree, as `eval/` is. Each path of a change starts at that
    root. The result is `None` outside a Git work tree.

    The digest holds one record for each change, sorted by the status and the path: the status, the path and a NUL
    byte, then the earlier path of a rename and a NUL byte, then the digest of the bytes of the file when the path is
    a file. Two contents of one changed file thus give two digests. The files of Looper (`NOT_BUILD`) are not changes.
    """
    def git(at, *arguments):
        return subprocess.run(["git", "-C", str(at), *arguments], capture_output=True)

    commit = git_head(directory)
    if commit is None:
        return None
    top = git(directory, "rev-parse", "--show-toplevel")
    if top.returncode != 0:
        return None
    root = os.fsdecode(top.stdout.rstrip(b"\n"))
    # `-z` gives each path as it is, without quotes, and it ends each path with a NUL byte. A rename has two paths.
    paths = git(root, "status", "--porcelain", "-z", "--untracked-files=all").stdout.split(b"\0")
    changes = []
    position = 0
    while paths[position]:
        code, path = paths[position][:2], paths[position][3:]
        renamed = b"R" in code or b"C" in code
        changes.append((code, path, paths[position + 1] if renamed else None))
        position += 2 if renamed else 1
    digest, count = hashlib.sha256(), 0
    for code, path, earlier in sorted(changes, key=lambda change: b" ".join(change[:2])):
        name = os.fsdecode(path)
        if any(name == entry or name.startswith(entry + "/") for entry in NOT_BUILD):
            continue
        digest.update(code + b" " + path + b"\0")
        if earlier is not None:
            digest.update(earlier + b"\0")
        file = Path(root) / name
        if file.is_file():
            with file.open("rb") as stream:
                digest.update(hashlib.file_digest(stream, "sha256").digest())
        count += 1
    return {
        "commit": commit,
        "dirty": count > 0,
        "changes": count,
        "changes_sha256": digest.hexdigest() if count else None,
    }


def build_record(directory, given: str | None = None) -> dict:
    """
    The build under test, for the run record. `given` is the commit of a build that runs from another tree than the
    harness. Without it, the build is that of the tree in `directory`.
    """
    if given is not None:
        return {"source": "option", "commit": given, "dirty": None, "changes": None, "changes_sha256": None}
    tree = build_of(directory)
    if tree is None:
        raise ValueError(f"{directory} is not a Git work tree. Give the commit of the build with --build.")
    return {"source": "tree", **tree}


def tasks_of(manifest_path, cache_dir, limit: int | None = None):
    """
    The tasks of a manifest in its order, as `(benchmark, pin, task)`. `limit` keeps the first tasks of the manifest.
    The dataset files must be in the cache: `fetch-datasets` downloads them. Each file must match the digest that
    the manifest pins.
    """
    manifest, data = manifests.read_manifest(manifest_path, json.loads(Path(manifest_path).read_bytes())["subset"])
    selected = []
    for benchmark, pin in manifest["benchmarks"].items():
        path = datasets.cached_path(cache_dir, pin)
        if not path.is_file():
            raise ValueError(
                f"{path} is not in the cache. Run `python3 -B -m eval.harness fetch-datasets --cache {cache_dir}`."
            )
        tasks = datasets.select_tasks(datasets.load_tasks(benchmark, datasets.read_rows(path, pin["sha256"])), pin, pin["tasks"])
        selected += [(benchmark, pin, task) for task in tasks]
    if limit is not None:
        selected = selected[:limit]
    if not selected:
        raise ValueError(f"{manifest_path} names no task.")
    for _, _, task in selected:
        file_name(task.id)
    return manifest, hashlib.sha256(data).hexdigest(), selected


def tasks_of_run(run: dict, manifest_path, cache_dir, limit: int | None = None):
    """
    The tasks of the batch that `run` records, read again from a manifest. The record of a batch states the digest of
    its manifest and its tasks. The manifest and the limit must give the same tasks.
    """
    manifest, sha256, entries = tasks_of(manifest_path, cache_dir, limit)
    stated = [(item["benchmark"], item["id"]) for item in run["tasks"]]
    if run["manifest"]["sha256"] != sha256 or stated != [(benchmark, task.id) for benchmark, _, task in entries]:
        raise ValueError(
            f"{manifest_path} with --limit {limit} does not give the tasks of the batch {run['batch_id']}. "
            "Pass the manifest and the limit of that batch."
        )
    return entries


def prepare_output(path, *, resume: bool = False) -> Path:
    """
    Makes the output directory of a batch. Without `resume`, the directory must be new or empty, because the result
    of a batch must be the result of that batch alone. With `resume`, the directory must hold the record of a batch.
    """
    output = Path(path)
    if resume:
        missing = [name for name in (RUN_FILE, TASKS_FILE, BUDGET_FILE) if not (output / name).is_file()]
        if missing:
            raise ValueError(f"{output} holds no {missing[0]}. A batch that resumes needs the record of its earlier part.")
        return output
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise ValueError(f"{output} holds files. Give a new directory for each batch, or pass --resume.")
    output.mkdir(parents=True, exist_ok=True)
    return output


def write_json(path, data) -> None:
    """ Writes JSON with two spaces of indentation. A reader sees the file of before or the new file, never a part. """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def relative(root, path) -> str | None:
    """ The path of a file of the batch, relative to the output directory. """
    return None if path is None else Path(path).resolve().relative_to(Path(root).resolve()).as_posix()


def file_of(root, folder: str, benchmark: str, task_id: str, suffix: str) -> Path:
    """ The path of the file of a task: `<folder>/<benchmark>/<task id><suffix>`. """
    return Path(root) / folder / benchmark / f"{file_name(task_id)}{suffix}"


def percentile(values, fraction: float) -> float | None:
    """ The value at `fraction` of the sorted values, with a straight line between two values. `None` without values. """
    ordered = sorted(values)
    if not ordered:
        return None
    position = fraction * (len(ordered) - 1)
    lower = int(position)
    upper = min(lower + 1, len(ordered) - 1)
    return round(ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower), 4)


def distribution(values) -> dict:
    ordered = [value for value in values if value is not None]
    return {
        "count": len(ordered),
        **{name: percentile(ordered, fraction) for name, fraction in (("median", 0.5), ("p90", 0.9))},
        "min": round(min(ordered), 4) if ordered else None,
        "max": round(max(ordered), 4) if ordered else None,
    }


class Stopped:
    """
    Why a batch admits no new task. `reason` is `None` while the batch runs. The first reason is the one that stays.
    Each task that waits for the budget of the batch wakes when the batch stops.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._reason: str | None = None
        self._detail: str | None = None
        self._wakers = []

    def add_waker(self, wake) -> None:
        """ Adds a function to call when the batch stops. """
        with self._lock:
            self._wakers.append(wake)
            stopped = self._reason is not None
        if stopped:
            wake()

    def stop(self, reason: str, detail: str) -> None:
        with self._lock:
            first = self._reason is None
            if first:
                self._reason, self._detail = reason, detail
            wakers = list(self._wakers)
        if first:
            for wake in wakers:
                wake()

    @property
    def reason(self) -> str | None:
        with self._lock:
            return self._reason

    @property
    def detail(self) -> str | None:
        with self._lock:
            return self._detail


def admit(budget, amount_usd: float, stage: str, label: str, *, stop: Stopped):
    """
    Admits one task or one call of `stage` through the budget of the batch. The call waits while other work in flight
    holds a reservation, because that work can free budget. The result is the admission and the seconds of that wait.
    The admission is `None` when the batch stopped, or when no reservation is in flight and the available budget still
    cannot cover the amount.
    """
    started = time.monotonic()
    while stop.reason is None:
        admission = budget.admit(amount_usd, stage, label)
        if admission is not None:
            return admission, round(time.monotonic() - started, 3)
        if not budget.wait_for_room(amount_usd, lambda: stop.reason is not None):
            break
    return None, round(time.monotonic() - started, 3)


class Recorder:
    """ Writes the result of each task when the task ends, with the budget. An interrupted batch thus states what ended. """

    def __init__(self, output, budget):
        self._output = Path(output)
        self._budget = budget
        self._results: dict[int, dict] = {}
        self._lock = threading.Lock()

    def set(self, position: int, result: dict) -> None:
        with self._lock:
            self._results[position] = result
            write_json(self._output / TASKS_FILE, [self._results[index] for index in sorted(self._results)])
            self._budget.save(self._output / BUDGET_FILE)

    def results(self, entries) -> list[dict]:
        """ The recorded results in the order of the tasks. A task without a record ended at an interrupt before it stated a result. """
        with self._lock:
            recorded = dict(self._results)
        results = [recorded.get(position) for position in range(len(entries))]
        if not all(results):
            # The reservation of such a task is in flight, and nothing will state its charge.
            self._budget.abandon_reserved()
            results = [
                result or result_of(entry, FAILED, reason="interrupted", detail=INTERRUPTED_DETAIL, spend=None)
                for result, entry in zip(results, entries)
            ]
        return results


def in_pool(entries, work, *, concurrency: int, recorder: Recorder, on_interrupt=None) -> list[dict]:
    """
    Calls `work(position, entry)` for each task, with at most `concurrency` tasks at a time, and gives each result to
    `recorder`. The results are in the order of the entries. After an interrupt, `on_interrupt` runs before the tasks
    in flight end, so that they can stop their work.
    """

    def run(item):
        position, entry = item
        result = work(position, entry)
        recorder.set(position, result)
        return result

    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        futures = []
        try:
            for item in enumerate(entries):
                futures.append(pool.submit(run, item))
            return [future.result() for future in futures]
        except KeyboardInterrupt:
            if on_interrupt is not None:
                on_interrupt()
            # A task that came to the pool after the interrupt states that the batch admitted it not. The tasks that
            # are in the pool make that result when they start.
            for position in range(len(futures), len(entries)):
                recorder.set(position, result_of(entries[position], NOT_ADMITTED, reason="interrupted", detail=INTERRUPTED_DETAIL, spend=None))
            raise


def result_of(entry, status: str, *, reason=None, detail=None, resumed=False, report=None, seconds=None, spend=None, **extra) -> dict:
    """
    The result of one task. `spend` is `None` before the task ran. It states `known_usd` (`None` when the actual
    charge is not known), `unknown_usd` and `reservation_usd`. `leaked_links` states each link of the report that
    leads to a page which holds an answer to the task.
    """
    benchmark, _, task = entry
    return {
        "benchmark": benchmark,
        "id": task.id,
        "row": task.row,
        "status": status,
        "reason": reason,
        "detail": detail,
        "resumed": resumed,
        "report": report,
        "seconds": seconds,
        "spend": spend,
        "grading": None,
        **extra,
    }


def unfinished_of(result: dict) -> list[dict]:
    """ The entries of the unfinished work of one task: its research stage, then its grading stage. """
    entries = []
    task = f"{result['benchmark']}:{result['id']}"
    if result["status"] != COMPLETED:
        entries.append(
            {
                "task": task,
                "stage": "research",
                "status": result["status"],
                "reason": result["reason"],
                "detail": result["detail"],
            }
        )
    grading = result["grading"]
    if grading is not None and grading["status"] != GRADED:
        entries.append(
            {"task": task, "stage": "grading", "status": grading["status"], "reason": grading["reason"], "detail": grading["detail"]}
        )
    return entries


def summarize(run: dict, results: list[dict], budget) -> dict:
    """
    The summary of a batch from the result of each task. The counts of the research stage and the counts of the
    grading stage are apart, and so are a task that failed and a task whose grading is incomplete.
    """
    counts = {status: 0 for status in RESEARCH_STATUSES}
    for result in results:
        counts[result["status"]] += 1
    attempted = [result for result in results if result["status"] != NOT_ADMITTED]
    known = [result["spend"]["known_usd"] for result in attempted if result["spend"] is not None]
    spend = {
        "known_usd": round(sum(value for value in known if value is not None), 6),
        "unknown_usd": round(sum(result["spend"]["unknown_usd"] for result in attempted if result["spend"] is not None), 6),
        "tasks_without_a_known_spend": sum(value is None for value in known),
    }
    spend["total_usd"] = round(spend["known_usd"] + spend["unknown_usd"], 6)
    # A task without a result ended at an interrupt before it stated its charge. The budget charges its reservation.
    spend["tasks_without_a_result"] = sum(result["spend"] is None for result in attempted)
    ended = [result["seconds"] for result in results if result["status"] in ENDED and result["seconds"] is not None]
    gradings = [result["grading"] for result in results if result["grading"] is not None]
    reasons: dict[str, int] = {}
    for grading in gradings:
        if grading["status"] == INCOMPLETE:
            reasons[grading["reason"]] = reasons.get(grading["reason"], 0) + 1
    unfinished = [entry for result in results for entry in unfinished_of(result)]
    # A report of a batch that an earlier build wrote states no leaked links, so it is not in the count.
    checked = [result for result in results if result["report"] is not None and "leaked_links" in result]
    leaked = {"reports_checked": len(checked), "cited": {f"{result['benchmark']}:{result['id']}": result["leaked_links"] for result in checked if result["leaked_links"]}}
    return {
        "version": VERSION,
        "batch_id": run["batch_id"],
        "kind": run["kind"],
        "leaked_links": leaked,
        "tasks": {
            "total": len(results),
            "attempted": len(attempted),
            "resumed": sum(result["resumed"] for result in results),
            "not_admitted": counts[NOT_ADMITTED],
        },
        "research": {
            **counts,
            "reports": sum(result["report"] is not None for result in results),
            "spend": spend,
            "latency_seconds": distribution(ended),
            "first_finding_seconds": distribution(
                result.get("first_finding_seconds") for result in results if result["status"] in ENDED
            ),
        },
        "grading": {
            "requested": bool(gradings),
            "graded": sum(grading["status"] == GRADED for grading in gradings),
            "incomplete": sum(grading["status"] == INCOMPLETE for grading in gradings),
            "incomplete_reasons": reasons,
            "not_graded": sum(grading["status"] == NOT_GRADED for grading in gradings),
            "spend_usd": {
                "known_usd": round(sum(grading["known_usd"] or 0.0 for grading in gradings), 6),
                "unknown_usd": round(sum(grading["unknown_usd"] for grading in gradings), 6),
            },
        },
        "budget": budget.as_json(),
        "unfinished": unfinished,
        "ok": not unfinished,
    }


def summary_lines(summary: dict) -> list[str]:
    """ The summary as lines that a person reads after a batch. """
    tasks, research, grading, budget = summary["tasks"], summary["research"], summary["grading"], summary["budget"]
    spend = research["spend"]
    lines = [
        f"{summary['kind']} batch {summary['batch_id']}: {tasks['total']} tasks, {tasks['attempted']} attempted, "
        f"{tasks['not_admitted']} not admitted, {tasks['resumed']} resumed from an earlier part.",
        "Research: {completed} completed, {partial} partial, {failed} failed, {cancelled} cancelled, "
        "{timed_out} timed out. {reports} reports.".format(**research),
        f"Research spend: {spend['known_usd']:.6f} USD known, {spend['unknown_usd']:.6f} USD not known, "
        f"charged at the reservation, in {spend['tasks_without_a_known_spend']} tasks without a known charge.",
    ]
    if spend["tasks_without_a_result"]:
        lines.append(
            f"{spend['tasks_without_a_result']} tasks ended without a result. "
            "The budget line charges their reservations as not known."
        )
    latency = research["latency_seconds"]
    if latency["count"]:
        lines.append(
            f"Latency of {latency['count']} tasks that ended: median {latency['median']} s, p90 {latency['p90']} s, "
            f"from {latency['min']} s to {latency['max']} s."
        )
    # The summary of a batch that an earlier build wrote states no leaked pages.
    leaked = summary.get("leaked_links")
    if leaked and leaked["reports_checked"]:
        lines.append(f"Leaked pages: {len(leaked['cited'])} of {leaked['reports_checked']} reports cite a page that holds an answer to its task.")
        lines += [f"  {task}: {link}" for task, links in leaked["cited"].items() for link in links]
    if not grading["requested"]:
        lines.append("Grading: not requested. The reports are stored for the grading step.")
    else:
        lines.append(
            f"Grading: {grading['graded']} graded, {grading['incomplete']} incomplete {grading['incomplete_reasons']}, "
            f"{grading['not_graded']} without a report. Spend: {grading['spend_usd']['known_usd']:.6f} USD known, "
            f"{grading['spend_usd']['unknown_usd']:.6f} USD not known."
        )
    lines.append(
        f"Budget: {budget['limit_usd']:.6f} USD. Spent {budget['spent_usd']:.6f} USD, reserved {budget['reserved_usd']:.6f} USD, "
        f"available {budget['available_usd']:.6f} USD."
    )
    if summary["ok"]:
        lines.append("Unfinished work: none.")
    else:
        lines.append(f"Unfinished work: {len(summary['unfinished'])} entries.")
        lines += [
            f"  {entry['task']}: {entry['stage']} {entry['status']} ({entry['reason']}). {entry['detail']}"
            for entry in summary["unfinished"]
        ]
    return lines


def finish(output, run: dict, results: list[dict], budget) -> dict:
    """ Writes the result of each task, the budget and the summary. The function returns the summary after it prints it. """
    summary = summarize(run, results, budget)
    write_json(output / TASKS_FILE, results)
    budget.save(output / BUDGET_FILE)
    write_json(output / SUMMARY_FILE, summary)
    for line in summary_lines(summary):
        print(line)
    return summary


def manifest_of(manifest: dict, sha256: str) -> dict:
    """ The pins of the datasets of a manifest, for the run record. """
    return {
        "subset": manifest["subset"],
        "sha256": sha256,
        "upstream_commit": manifest.get("upstream_commit"),
        "benchmarks": {
            benchmark: {name: pin[name] for name in ("publisher", "revision", "file", "sha256")}
            for benchmark, pin in manifest["benchmarks"].items()
        },
    }
