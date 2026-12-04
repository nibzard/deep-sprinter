"""The command `judge`: the grading of stored reports as a step of its own (T043).

This stage reads reports, and it makes no research run. Two sources of reports exist:

- A batch of `bench` or of `bench-legacy`. `grade_in_place` grades its reports in its directory. The record of the
  batch then names the judge, and the budget of the batch covers the calls.
- A directory with stored reports, `<root>/<benchmark>/<task id>.md`. `stored_batch` makes a new directory of a batch
  with a copy of each report, and it grades them there. The record of that batch states the model that wrote the
  reports, because a comparison needs the family of the writer.
"""

from dataclasses import dataclass
from pathlib import Path

from . import batch, grading, judges, runner
from .budget import BatchBudget

JUDGED_OUTPUT = batch.EVAL / "out" / "judged"
""" The spend of the research stage of a batch of stored reports. That stage ran outside this harness. """
NO_SPEND = {"known_usd": 0.0, "unknown_usd": 0.0, "reservation_usd": 0.0}


@dataclass(frozen=True)
class StoredOptions:
    """
    The options of a batch of stored reports. `reports` is the directory with the reports. `label` names the model
    that wrote them. `writer_mode` is `sota` when a frontier model wrote them (spec.md §5.3).
    """
    reports: Path
    label: str
    output: Path
    name: str = "stored"
    writer_mode: str = "default"
    retrieval: str = "not stated"
    manifest: Path = batch.MANIFESTS / "development-v1.json"
    cache: Path = batch.DEFAULT_CACHE
    limit: int | None = None
    budget_usd: float = batch.GRADING_ALLOWANCE_USD
    concurrency: int = grading.DEFAULT_CONCURRENCY
    build: str | None = None
    conditions: tuple[tuple[str, str], ...] = ()


def check_options(options: StoredOptions) -> None:
    if not options.label.strip():
        raise ValueError("State the model that wrote the reports in --writer-label.")
    if options.writer_mode not in runner.WRITER_MODES:
        raise ValueError(f"writer_mode must be one of {', '.join(runner.WRITER_MODES)}.")
    if options.concurrency < 1:
        raise ValueError("concurrency must be 1 or more.")
    if options.limit is not None and options.limit < 1:
        raise ValueError("limit must be 1 or more.")
    if options.budget_usd <= 0:
        raise ValueError("The budget of a batch must be above zero.")


def stored_result(entry, output, root) -> dict:
    """
    The result of the research stage of one task of a batch of stored reports: a copy of its report, or the reason
    that it has none. The copy has the bytes of the stored report, so its digest is the digest of that report.
    """
    benchmark, _, task = entry
    source = Path(root) / benchmark / f"{batch.file_name(task.id)}.md"
    content = source.read_bytes() if source.is_file() else b""
    if not content.strip():
        return batch.result_of(entry, batch.NOT_ADMITTED, reason="no_stored_report", detail=f"{source} holds no report.", spend=None)
    report = batch.file_of(output, batch.REPORTS, benchmark, task.id, ".md")
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_bytes(content)
    return batch.result_of(entry, batch.COMPLETED, report=batch.relative(output, report), seconds=None, spend=dict(NO_SPEND), stored_from=str(source))


@batch.one_interrupt
def stored_batch(options: StoredOptions, *, judge, batch_id: str | None = None) -> dict:
    """
    Makes a batch of the stored reports that the tasks of the manifest have, and grades them. The output directory is
    new. `batch_id` is the identifier of the batch. Without it, the batch gets one.
    """
    check_options(options)
    registry = judges.Registry()
    manifest, sha256, entries = batch.tasks_of(options.manifest, options.cache, options.limit)
    build = batch.build_record(batch.EVAL, options.build)
    root = Path(options.reports).resolve()
    if not root.is_dir():
        raise ValueError(f"{root} is not a directory with the reports <benchmark>/<task id>.md.")
    # Each check is above. The output directory comes into being when the batch starts.
    output = batch.prepare_output(options.output)
    print(f"Output: {output}", flush=True)
    batch_id = batch_id or batch.new_batch_id()
    budget = BatchBudget(options.budget_usd)
    run = {
        "version": batch.VERSION,
        "kind": "stored",
        "batch_id": batch_id,
        "started_at": batch.utc_now(),
        "build": build,
        "system": {"name": options.name, "path": str(root)},
        "writer_mode": options.writer_mode,
        "writer_label": options.label.strip(),
        "writer_family": judges.family_of(options.label, registry),
        "retrieval": {"conditions": options.retrieval},
        "conditions": dict(options.conditions),
        "manifest": batch.manifest_of(manifest, sha256),
        "tasks": [{"benchmark": benchmark, "id": task.id, "row": task.row} for benchmark, _, task in entries],
        "budget_usd": options.budget_usd,
        "judge": None,
    }
    batch.write_json(output / batch.RUN_FILE, run)
    stop = batch.Stopped()
    stop.add_waker(budget.wake)
    recorder = batch.Recorder(output, budget)
    results = []
    for position, entry in enumerate(entries):
        results.append(stored_result(entry, output, root))
        recorder.set(position, results[-1])
    return _grade(output, run, entries, results, budget, judge, stop=stop, concurrency=options.concurrency)


@batch.one_interrupt
def grade_in_place(directory, judge, *, manifest, cache, limit: int | None = None, concurrency: int = grading.DEFAULT_CONCURRENCY) -> dict:
    """
    Grades the stored reports of the batch in `directory` with `judge`, in that directory. A verdict with the key of
    its report, of its rubric and of that judge stays, so a later call grades only the criteria without one. The
    record of the batch names the judge of the last call. The budget is that of the batch.
    """
    output = Path(directory)
    run = batch.read_json(output / batch.RUN_FILE)
    results = batch.read_json(output / batch.TASKS_FILE)
    budget = BatchBudget.load(output / batch.BUDGET_FILE)
    entries = batch.tasks_of_run(run, manifest, cache, limit)
    earlier = run.get("judge")
    if earlier is not None and not grading.same_judge(earlier, judge):
        # Another configuration of the judge grades the reports again. The verdicts of the earlier judge stay in their
        # files with their own key. The spend of that grading stays in the history of the batch and in its budget. A
        # price or a limit of the request that changed keeps the verdicts and the spend of each task.
        spend = {"known_usd": 0.0, "unknown_usd": 0.0}
        for result in results:
            if result["grading"]:
                for name in spend:
                    spend[name] = round(spend[name] + result["grading"][name], 6)
        run.setdefault("judge_history", []).append({**earlier, "grading_spend_usd": spend})
        results = [{**result, "grading": None} for result in results]
    stop = batch.Stopped()
    stop.add_waker(budget.wake)
    return _grade(output, run, entries, results, budget, judge, stop=stop, concurrency=concurrency)


def _grade(output, run: dict, entries, results, budget, judge, *, stop: batch.Stopped, concurrency: int) -> dict:
    """ The grading stage of a batch that is apart from its research stage. The record of the batch names the judge before the first call. """
    run["judge"] = grading.describe(judge)
    batch.write_json(output / batch.RUN_FILE, run)
    graded = grading.grade_batch(judge, entries, output, budget, results, stop=stop, concurrency=concurrency)
    return batch.finish(output, run, graded, budget)
