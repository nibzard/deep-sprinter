"""The subprocess adapter for the legacy baseline: one task in a child process of the legacy harness.

The command line, the environment variables and the output files follow the runner in
`docs/upstream-inventory.md`, section 7.2. This module imports no upstream code. The batch, the budget and the
resume rule belong to the HTTP benchmark runner (T031). Two defects of that runner are not here: a timed-out child
is stopped, and the caller gives the key of the browse cache of each run.
"""

from dataclasses import dataclass, replace
import os
from pathlib import Path
import signal
import subprocess
import time

from .datasets import Task

ERROR_CHARACTERS = 500


@dataclass(frozen=True)
class LegacyResult:
    """ The end of one legacy task. `status` is `completed`, `failed` or `timed_out`. A path is absent when the child wrote no such file. """

    task_id: str
    status: str
    seconds: float
    exit_code: int | None
    error: str | None
    report: Path | None
    usage: Path | None
    meta: Path | None


def legacy_command(checkout) -> list[str]:
    """ The command line of the legacy harness in its checkout, without the arguments of a task. """
    return ["bun", "run", str(Path(checkout).resolve() / "src" / "bench.ts")]


def legacy_arguments(prompt: str, report: Path, usage: Path, depth: str = "quick", max_sources: int = 10) -> list[str]:
    """ The arguments of one task. The prompt is the only field of the task that reaches the legacy harness. """
    return [
        "--topic", prompt,
        "--output", str(report),
        "--usage-output", str(usage),
        "--depth", depth,
        "--max-sources", str(max_sources),
    ]


def report_paths(directory, benchmark: str, task_id: str) -> tuple[Path, Path]:
    """ The report of a task and its usage sidecar, as absolute paths. The child runs in another directory. """
    report = (Path(directory) / benchmark / f"{task_id}.md").resolve()
    return report, report.with_suffix(".usage.json")


def written(*paths: Path) -> tuple[Path | None, ...]:
    """ Each path that holds a file with content, and `None` for each other path. """
    return tuple(path if path.is_file() and path.stat().st_size > 0 else None for path in paths)


def run_legacy(
    command: list[str],
    task: Task,
    report: Path,
    usage: Path,
    *,
    directory,
    timeout: int,
    cache_key: str,
    depth: str = "quick",
    max_sources: int = 10,
) -> LegacyResult:
    """
    Runs one task in a child process and waits for at most `timeout` seconds. The child receives that limit in
    `MAX_DURATION` and `cache_key` in `BENCH_CACHE_KEY`. A timed-out child is stopped with each process that it
    started.
    """
    environment = os.environ.copy()
    environment["MAX_DURATION"] = str(timeout)
    environment["BENCH_CACHE_KEY"] = cache_key
    meta = report.with_suffix(".meta.json")
    child = subprocess.Popen(
        [*command, *legacy_arguments(task.prompt, report, usage, depth, max_sources)],
        cwd=directory,
        env=environment,
        # A session of its own puts the child and each process that it starts in one process group.
        start_new_session=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
    )
    start = time.monotonic()
    timed_out = False
    try:
        _, stderr = child.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.communicate()
        timed_out = True
    result = LegacyResult(task.id, "", round(time.monotonic() - start, 3), None, None, *written(report, usage, meta))
    if timed_out:
        return replace(result, status="timed_out", error=f"Timed out after {timeout} seconds.")
    if child.returncode != 0:
        error = stderr.strip()[:ERROR_CHARACTERS] or f"The legacy harness exited with status {child.returncode}."
        return replace(result, status="failed", exit_code=child.returncode, error=error)
    if result.report is None:
        return replace(result, status="failed", exit_code=0, error="The legacy harness exited with status 0 and wrote no report.")
    return replace(result, status="completed", exit_code=0)
