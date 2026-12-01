"""The grading stage of a benchmark batch (spec.md §13.2, §13.3).

The grading stage is apart from the research stage. It reads the reports that the research stage stored, and it makes
no research run. A judge states, for one criterion of one task, whether the report meets the criterion. Each call of
the judge passes the budget of the batch before it starts.

The verdict of each criterion is a record in `verdicts/BENCHMARK/TASK.jsonl`. A later stage grades only the criteria
that have no record for the content of the report and for the judge. A task without a report is `not_graded`. A task
with a criterion that has no verdict is `incomplete`, with the reason `budget` or `error`. These two statuses are
apart from the status of the research stage.

T043 adds the adapters of the judges for the providers. They implement the port `Judge`.
"""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import time

from . import batch
from .budget import GRADING, MICRO_USD, to_micro

DEFAULT_CONCURRENCY = 4


@dataclass(frozen=True)
class Verdict:
    """ The verdict of a judge on one criterion. `known_usd` is `None` when the judge states no charge. """

    met: bool
    known_usd: float | None = None
    model: str | None = None
    confidence: float | None = None
    reasoning: str | None = None
    tokens_used: int | None = None


class Judge:
    """
    The port of a judge. An adapter of T043 implements it for a provider.

    - `estimate_usd` is the highest charge that one call can have. The batch reserves it before the call.
    - `judge` gets the task, the criterion and the text of the stored report only. Its result states `met` as a
      boolean, and `known_usd` as a number or `None`. A verdict that does not parse is an error, never a verdict
      `met=false`.
    - The batch can call `judge` from several threads at the same time.
    """

    name = "judge"

    def describe(self) -> dict:
        """ The settings of the judge that the run record states apart from its name. """
        return {}

    def estimate_usd(self, task, criterion) -> float:
        raise NotImplementedError

    def judge(self, task, criterion, report: str) -> Verdict:
        raise NotImplementedError


def describe(judge) -> dict:
    """ The judge of a batch, for the run record. """
    return {"name": judge.name, **judge.describe()}


def verdict_path(output, benchmark: str, task_id: str) -> Path:
    """ The verdict records of one task: `verdicts/BENCHMARK/TASK.jsonl`. """
    return batch.file_of(output, batch.VERDICTS, benchmark, task_id, ".jsonl")


def stored_verdicts(path) -> dict[str, dict]:
    """
    The last record of each criterion in a verdict file. A last record that an interrupt cut is removed, so that the
    next record is a line of its own.
    """
    if not path.is_file():
        return {}
    lines = path.read_text(encoding="utf-8").splitlines()
    stored: dict[str, dict] = {}
    for index, line in enumerate(lines):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except ValueError:
            if index < len(lines) - 1:
                raise ValueError(f"Line {index + 1} of {path} is not a verdict record.") from None
            path.write_text("".join(kept + "\n" for kept in lines[:index]), encoding="utf-8")
            break
        stored[record["criterion_id"]] = record
    return stored


def grade_task(judge: Judge, entry, output, budget, *, stop: batch.Stopped, previous: dict | None = None, clock=time.monotonic) -> dict:
    """
    Grades the criteria of one task that have no verdict for the stored report. The result states the status and the
    spend. `previous` is the grading of an earlier part of a resumed batch: its spend stays in the result.
    """
    benchmark, _, task = entry
    label = f"{benchmark}:{task.id}"
    previous = previous or {}
    result = {
        "status": batch.GRADED,
        "reason": None,
        "detail": None,
        "criteria": len(task.criteria),
        "judged": 0,
        "known_usd": previous.get("known_usd", 0.0),
        "unknown_usd": previous.get("unknown_usd", 0.0),
    }
    report = batch.file_of(output, batch.REPORTS, benchmark, task.id, ".md")
    if not report.is_file() or report.stat().st_size == 0:
        return {**result, "status": batch.NOT_GRADED, "reason": "no_report", "detail": "The research stage left no report to grade."}
    text = report.read_text(encoding="utf-8")
    digest = hashlib.sha256(report.read_bytes()).hexdigest()
    path = verdict_path(output, benchmark, task.id)
    # A verdict is good for the content of the report that it graded, and for the judge that gave it.
    done = {key for key, record in stored_verdicts(path).items() if record.get("report_sha256") == digest and record.get("judge") == judge.name}
    result["judged"] = sum(criterion.id in done for criterion in task.criteria)
    admission = None
    try:
        for criterion in task.criteria:
            if criterion.id in done:
                continue
            estimate = judge.estimate_usd(task, criterion)
            admission, _ = batch.admit(budget, estimate, GRADING, f"{label}:{criterion.id}", stop=stop)
            if admission is None:
                # The batch stopped, or the available budget cannot cover the call and no call is in flight.
                result.update(
                    status=batch.INCOMPLETE,
                    reason=stop.reason or "budget",
                    detail=stop.detail
                    if stop.reason
                    else f"The available budget ({budget.available_usd:.6f} USD) is below the estimate {estimate:.6f} USD of the next grading call.",
                )
                break
            started = clock()
            try:
                verdict = judge.judge(task, criterion, text)
                met, known = _checked(verdict)
            except Exception as error:
                # The call can have reached a provider, so its reservation stays charged.
                admission.settle()
                result.update(status=batch.INCOMPLETE, reason="error", detail=f"{type(error).__name__}: {error}")
                result["unknown_usd"] = round(result["unknown_usd"] + admission.usd, 6)
                break
            admission.settle(known)
            spend = admission.spend()
            # The spend comes to the result before the record is stored. An interrupt or an error in the storage keeps it.
            result["known_usd"] = round(result["known_usd"] + (spend["known_usd"] or 0.0), 6)
            result["unknown_usd"] = round(result["unknown_usd"] + spend["unknown_usd"], 6)
            try:
                _append(
                    path,
                    {
                        "task_id": task.id,
                        "benchmark": benchmark,
                        "criterion_id": criterion.id,
                        "met": met,
                        "judge": judge.name,
                        "report_sha256": digest,
                        "model": verdict.model,
                        "confidence": verdict.confidence,
                        "reasoning": verdict.reasoning,
                        "tokens_used": verdict.tokens_used,
                        "known_cost_usd": spend["known_usd"],
                        "estimated_cost_usd": spend["unknown_usd"] or None,
                        "duration_seconds": round(clock() - started, 3),
                    },
                )
            except OSError as error:
                # The verdict is not stored. The call ended, so its charge stays in the result.
                result.update(status=batch.INCOMPLETE, reason="error", detail=f"{type(error).__name__}: {error}")
                break
            result["judged"] += 1
    except KeyboardInterrupt:
        # The interrupt came to this call in its own thread. The batch stops. A call that did not end can have reached
        # a provider, so its reservation is a charge that stays unknown.
        if admission is not None and not admission.ended:
            admission.settle()
            result["unknown_usd"] = round(result["unknown_usd"] + admission.usd, 6)
        result.update(status=batch.INCOMPLETE, reason="interrupted", detail=batch.INTERRUPTED_DETAIL)
        stop.stop("interrupted", batch.INTERRUPTED_DETAIL)
        return result
    return result


def _checked(verdict: Verdict) -> tuple[bool, float | None]:
    """ `met` and the known charge of a verdict, after a check of their types. A bad verdict is an error of the judge. """
    if not isinstance(verdict.met, bool):
        raise ValueError("A verdict states `met` as true or false.")
    return verdict.met, None if verdict.known_usd is None else to_micro(verdict.known_usd) / MICRO_USD


def _append(path: Path, record: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(record, ensure_ascii=False) + "\n")


def grade_batch(judge: Judge, entries, output, budget, results, *, stop: batch.Stopped, concurrency=DEFAULT_CONCURRENCY, clock=time.monotonic) -> list[dict]:
    """
    Grades each task that has a stored report. The result is `results` with the `grading` member of each task. An
    interrupt ends the grading stage. The calls in flight end and keep their verdicts. Each criterion that has no
    verdict then makes its task `incomplete` with the reason `interrupted`.
    """
    pending = list(zip(entries, results))

    def work(item):
        entry, result = item
        try:
            return {**result, "grading": grade_task(judge, entry, output, budget, stop=stop, previous=result["grading"], clock=clock)}
        except Exception as error:
            # A verdict file that is not valid. The verdict records that are stored stay.
            return {
                **result,
                "grading": {
                    "status": batch.INCOMPLETE,
                    "reason": "error",
                    "detail": f"{type(error).__name__}: {error}",
                    "criteria": len(entry[2].criteria),
                    "judged": 0,
                    "known_usd": result["grading"]["known_usd"] if result["grading"] else 0.0,
                    "unknown_usd": result["grading"]["unknown_usd"] if result["grading"] else 0.0,
                },
            }

    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        futures = []
        try:
            for item in pending:
                futures.append(pool.submit(work, item))
            return [future.result() for future in futures]
        except KeyboardInterrupt:
            # The batch stops, so no later grading call is admitted. The calls in flight end.
            stop.stop("interrupted", batch.INTERRUPTED_DETAIL)
            graded = []
            for future, item in zip(futures, pending):
                try:
                    graded.append(future.result())
                except KeyboardInterrupt:
                    # The interrupt came to the task outside its grading calls. The verdicts that are stored stay.
                    graded.append(work(item))
            # No call is in flight now. The reservation of a call that did not end is a charge that is not known.
            budget.abandon_reserved()
            # The batch stopped, so each of these tasks makes no call.
            return graded + [work(item) for item in pending[len(futures):]]
