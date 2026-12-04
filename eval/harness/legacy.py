"""The subprocess adapter for the legacy baseline: one task in a child process of the legacy harness.

The command line, the environment variables and the output files follow the runner in
`docs/upstream-inventory.md`, section 7.2. This module imports no upstream code. Two defects of that runner are not
here: a timed-out child is stopped, and the caller gives the key of the browse cache of each run.

The batch of the legacy baseline is here too (T031). `legacy_batch` runs the tasks of a manifest through `run_legacy`,
with one budget for the batch and the resume rule of the upstream runner.
"""

from dataclasses import dataclass, replace
import os
from pathlib import Path
import signal
import subprocess
import threading
import time

from . import batch, grading
from .budget import RESEARCH, BatchBudget

ERROR_CHARACTERS = 500
STOP_SLICE_SECONDS = 0.5
INTERRUPTED_DETAIL = "The adapter stopped the child at an interrupt."

BASELINE = {
    "name": "upstream-single-agent",
    "harness": "single agent loop",
    "entry": "src/bench.ts",
    "uses_v1": False,
}
"""
The legacy baseline that pairs with an HTTP batch (`docs/upstream-inventory.md`, sections 7.2 and 9). Upstream
measures the single agent loop through `src/bench.ts`. That bridge does not go through `/v1`.
"""


def baseline_of(manifest_commit) -> dict:
    """ The legacy baseline of the commit that the manifest names. """
    return {**BASELINE, "manifest_commit": manifest_commit}


@dataclass(frozen=True)
class LegacyResult:
    """
    The end of one legacy task. `status` is `completed`, `failed` or `timed_out`. A path is absent when the child
    wrote no such file. `interrupted` is true when the adapter stopped the child because the batch ended.
    """

    task_id: str
    status: str
    seconds: float
    exit_code: int | None
    error: str | None
    report: Path | None
    usage: Path | None
    meta: Path | None
    interrupted: bool = False


@dataclass(frozen=True)
class LegacyOptions:
    """
    The options of a legacy batch. `checkout` is the upstream checkout at the pinned revision. `command` replaces the
    bridge of that checkout, for a check with a stand-in process. `task_reserve_usd` is the amount that the batch
    reserves for one task: the legacy harness states no cost, so that amount stays charged.
    """

    output: Path
    retrieval: str
    task_reserve_usd: float
    checkout: Path | None = None
    command: list[str] | None = None
    manifest: Path = batch.MANIFESTS / "development-v1.json"
    cache: Path = batch.DEFAULT_CACHE
    limit: int | None = None
    budget_usd: float = batch.DEFAULT_BUDGET_USD
    concurrency: int = 6
    timeout_seconds: int = 900
    depth: str = "quick"
    max_sources: int = 10
    cache_prefix: str | None = None
    cache_condition: str = "cold"
    resume: bool = False
    build: str | None = None
    conditions: tuple[tuple[str, str], ...] = ()


def legacy_command(checkout) -> list[str]:
    """ The command line of the legacy harness in its checkout, without the arguments of a task. """
    return ["bun", "run", str(Path(checkout).resolve() / "src" / "bench.ts")]


def legacy_arguments(prompt: str, report: Path, usage: Path, depth: str, max_sources: int) -> list[str]:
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


def resume_rule(report: Path, usage: Path) -> bool:
    """
    The resume rule of the upstream runner: a task is skipped only when its report is not empty and its usage sidecar
    exists. The adapter stops a timed-out child, so the two files of a task do not change after its result.
    """
    return report.is_file() and report.stat().st_size > 0 and usage.is_file()


def _stop(child: subprocess.Popen) -> None:
    """ Stops the child with each process that it started. They are in one process group. """
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        # The child ended a moment before the signal.
        pass


def run_legacy(
    command: list[str],
    task,
    report: Path,
    usage: Path,
    *,
    directory,
    timeout: int,
    cache_key: str,
    depth: str = "quick",
    max_sources: int = 10,
    stop: threading.Event | None = None,
    clock=time.monotonic,
) -> LegacyResult:
    """
    Runs one task in a child process and waits for at most `timeout` seconds. The child receives that limit in
    `MAX_DURATION` and `cache_key` in `BENCH_CACHE_KEY`. A timed-out child is stopped with each process that it
    started. With `stop`, the adapter also stops the child when that event is set.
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
    try:
        start = clock()
        ended = ""
        running = True
        while running and not ended:
            if stop is not None and stop.is_set():
                ended = "interrupted"
            elif clock() - start >= timeout:
                ended = "timed_out"
            else:
                # With `stop`, the adapter looks at the event again after each slice of half a second.
                wait = timeout if stop is None else min(STOP_SLICE_SECONDS, timeout)
                try:
                    _, stderr = child.communicate(timeout=wait)
                except subprocess.TimeoutExpired:
                    pass
                else:
                    running = False
        if ended:
            _stop(child)
            child.communicate()
    except BaseException:
        # An interrupt must not leave the child running, also one that comes before the first reading of the clock.
        _stop(child)
        child.communicate()
        raise
    result = LegacyResult(task.id, "", round(clock() - start, 3), None, None, *written(report, usage, meta))
    if ended == "interrupted":
        return replace(result, status="failed", error=INTERRUPTED_DETAIL, interrupted=True)
    if ended == "timed_out":
        return replace(result, status="timed_out", error=f"Timed out after {timeout} seconds.")
    if child.returncode != 0:
        error = stderr.strip()[:ERROR_CHARACTERS] or f"The legacy harness exited with status {child.returncode}."
        return replace(result, status="failed", exit_code=child.returncode, error=error)
    if result.report is None:
        return replace(result, status="failed", exit_code=0, error="The legacy harness exited with status 0 and wrote no report.")
    return replace(result, status="completed", exit_code=0)


def check_options(options: LegacyOptions) -> None:
    if options.checkout is None and options.command is None:
        raise ValueError("Give --checkout, or --command with a stand-in of the legacy harness.")
    if options.task_reserve_usd <= 0:
        raise ValueError("task-reserve-usd must be above zero.")
    if not options.retrieval.strip():
        raise ValueError("State the retrieval conditions of the batch in --retrieval.")
    if options.concurrency < 1:
        raise ValueError("concurrency must be 1 or more.")
    if options.limit is not None and options.limit < 1:
        raise ValueError("limit must be 1 or more.")
    if options.timeout_seconds < 1:
        raise ValueError("timeout-s must be 1 or more.")
    if options.max_sources < 1:
        raise ValueError("max-sources must be 1 or more.")
    if options.depth not in ("quick", "deep"):
        raise ValueError("depth must be quick or deep.")
    if options.budget_usd <= 0:
        raise ValueError("The budget of a batch must be above zero.")


def baseline_record(options: LegacyOptions, command: list[str], manifest_commit) -> dict:
    """ What a legacy batch states about the baseline that it ran, so that a paired HTTP batch names the same one. """
    commit = None if options.checkout is None else batch.git_head(Path(options.checkout))
    return {
        **baseline_of(manifest_commit),
        "checkout": None if options.checkout is None else str(Path(options.checkout).resolve()),
        "commit": commit,
        "matches_manifest_commit": commit == manifest_commit if commit is not None else None,
        "command": list(command),
        "stand_in": options.command is not None,
    }


def legacy_record(options: LegacyOptions, batch_id: str, build: dict, command: list[str], manifest: dict, sha256: str, entries, cache_prefix: str) -> dict:
    """ `run.json` of a legacy batch: the conditions of the batch. """
    return {
        "version": batch.VERSION,
        "kind": "legacy",
        "batch_id": batch_id,
        "started_at": batch.utc_now(),
        "build": build,
        "system": {"name": BASELINE["name"], "path": "subprocess", "depth": options.depth, "max_sources": options.max_sources},
        "legacy_baseline": baseline_record(options, command, manifest.get("upstream_commit")),
        "retrieval": {
            "conditions": options.retrieval,
            "cache": options.cache_condition,
            "cache_key_prefix": cache_prefix,
            "concurrency": options.concurrency,
        },
        "conditions": dict(options.conditions),
        "task_reserve_usd": options.task_reserve_usd,
        "timeout_seconds": options.timeout_seconds,
        "manifest": batch.manifest_of(manifest, sha256),
        "tasks": [{"benchmark": benchmark, "id": task.id, "row": task.row} for benchmark, _, task in entries],
        "budget_usd": options.budget_usd,
        "judge": None,
        "resumed_at": [],
    }


def legacy_task(entry, *, output, directory, command, budget, stop, cache_prefix, cache_condition, timeout, depth, max_sources, reserve_usd, abort) -> dict:
    """ One task of a legacy batch: admit, run the child, and charge the reservation. """
    benchmark, _, task = entry
    label = f"{benchmark}:{task.id}"
    admission, waited = batch.admit(budget, reserve_usd, RESEARCH, label, stop=stop)
    if admission is None:
        if stop.reason is not None:
            return batch.result_of(entry, batch.NOT_ADMITTED, reason=stop.reason, detail=stop.detail, spend=None)
        return batch.result_of(
            entry,
            batch.NOT_ADMITTED,
            reason="budget",
            detail=f"The available budget ({budget.available_usd:.6f} USD) is below the {reserve_usd:.6f} USD that one task reserves, and no task is in flight.",
            spend=None,
            budget_wait_seconds=waited,
        )
    report, usage = report_paths(output / batch.REPORTS, benchmark, task.id)
    cache_key = f"{cache_prefix}:{benchmark}:{task.id}"
    try:
        outcome = run_legacy(
            command, task, report, usage, directory=directory, timeout=timeout, cache_key=cache_key,
            depth=depth, max_sources=max_sources, stop=abort,
        )
    except (OSError, ValueError) as error:
        # The command did not start: its program is missing, or its command line is not valid. Nothing was spent.
        admission.release()
        stop.stop("command", f"{type(error).__name__}: {error}")
        return batch.result_of(entry, batch.FAILED, reason="not_started", detail=f"{type(error).__name__}: {error}", spend=admission.spend(), cache_key=cache_key, budget_wait_seconds=waited)
    # The legacy harness states no cost. The reservation stays charged.
    admission.settle()
    status = {batch.COMPLETED: batch.COMPLETED, "failed": batch.FAILED, "timed_out": batch.TIMED_OUT}[outcome.status]
    reason = None
    if outcome.interrupted:
        # The batch ended at an interrupt. That is the status of a run that the HTTP runner stops for the same cause.
        status, reason = batch.CANCELLED, "interrupted"
    elif outcome.status == "timed_out":
        reason = "timeout"
    elif outcome.status == "failed":
        reason = "no_report" if outcome.exit_code == 0 else f"exit_{outcome.exit_code}"
    return batch.result_of(
        entry,
        status,
        reason=reason,
        detail=outcome.error,
        report=batch.relative(output, outcome.report),
        seconds=outcome.seconds,
        spend=admission.spend(),
        cache_key=cache_key,
        cache_condition=cache_condition,
        exit_code=outcome.exit_code,
        budget_wait_seconds=waited,
    )


def earlier_result(entry, previous: dict, output) -> dict | None:
    """ The result of an earlier part for a task that the resume rule skips, or `None` when the task must run. """
    benchmark, _, task = entry
    earlier = previous.get(f"{benchmark}:{task.id}")
    report, usage = report_paths(output / batch.REPORTS, benchmark, task.id)
    if earlier is None or earlier["status"] != batch.COMPLETED or not resume_rule(report, usage):
        return None
    return {**earlier, "resumed": True, "report": batch.relative(output, report)}


@batch.one_interrupt
def legacy_batch(options: LegacyOptions, *, judge=None, batch_id: str | None = None) -> dict:
    """
    Runs one legacy batch and returns its summary. A resumed batch reads the record of its earlier part in the output
    directory. It keeps the cache key prefix of the first part. `batch_id` is the identifier of a new batch. Without
    it, the batch gets one.
    """
    check_options(options)
    manifest, sha256, entries = batch.tasks_of(options.manifest, options.cache, options.limit)
    build = batch.build_record(batch.EVAL, options.build)
    command = list(options.command) if options.command is not None else legacy_command(options.checkout)
    # Each check is above. The output directory comes into being when the batch starts.
    output = batch.prepare_output(options.output, resume=options.resume)
    print(f"Output: {output}", flush=True)
    directory = options.checkout if options.checkout is not None else output
    if options.resume:
        run = batch.read_json(output / batch.RUN_FILE)
        previous = {f"{result['benchmark']}:{result['id']}": result for result in batch.read_json(output / batch.TASKS_FILE)}
        budget = BatchBudget.load(output / batch.BUDGET_FILE)
        run["resumed_at"].append(batch.utc_now())
    else:
        batch_id = batch_id or batch.new_batch_id()
        run = legacy_record(options, batch_id, build, command, manifest, sha256, entries, options.cache_prefix or batch_id)
        previous = {}
        budget = BatchBudget(options.budget_usd)
    batch.write_json(output / batch.RUN_FILE, run)
    stop = batch.Stopped()
    stop.add_waker(budget.wake)
    abort = threading.Event()

    def work(position, entry):
        done = earlier_result(entry, previous, output)
        if done is not None:
            return done
        return legacy_task(
            entry,
            output=output,
            directory=directory,
            command=command,
            budget=budget,
            stop=stop,
            cache_prefix=run["retrieval"]["cache_key_prefix"],
            cache_condition=run["retrieval"]["cache"],
            timeout=run["timeout_seconds"],
            depth=run["system"]["depth"],
            max_sources=run["system"]["max_sources"],
            reserve_usd=run["task_reserve_usd"],
            abort=abort,
        )

    def interrupt():
        stop.stop("interrupted", batch.INTERRUPTED_DETAIL)
        abort.set()

    recorder = batch.Recorder(output, budget)
    try:
        results = batch.in_pool(entries, work, concurrency=options.concurrency, recorder=recorder, on_interrupt=interrupt)
    except KeyboardInterrupt:
        # The children in flight stop before their result. The grading stage does not run.
        return batch.finish(output, run, recorder.results(entries), budget)
    if judge is not None:
        run["judge"] = grading.describe(judge)
        batch.write_json(output / batch.RUN_FILE, run)
        results = grading.grade_batch(judge, entries, output, budget, results, stop=stop)
    return batch.finish(output, run, results, budget)
