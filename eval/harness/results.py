"""The results of a batch: its scores, the comparison of two batches, and the agreement of two judges (T043).

`score_batch` reads the verdict records of one judge in the directory of a batch. The two benchmarks stay apart. A
task counts in the totals only when the judge gave a verdict for each of its criteria, and each verdict has the key of
the stored report of that task.

`compare` compares two scores task by task, on the tasks that the two sides graded. It states the changes, the wins
and the losses, the completed and the attempted tasks, and the scores with the length of the reports. A side with a
SOTA writer needs a judge of another family than that writer (spec.md §13.3).

`agreement_batch` measures the agreement of the judge of a batch with reference judges, on the criteria that the two
judged. It states the regrade: the score of the judge against the recorded score of each reference on the same reports.
"""

import hashlib
import itertools
import json
import math
from pathlib import Path

from . import batch, grading, judges, scoring
from .judges import Registry

VERSION = 1
""" The members of the record of a batch that state the system that wrote its reports. """
SIDE = ("kind", "batch_id", "system", "build", "writer_mode", "writer_label", "depth", "research_mode", "optimize_for", "retrieval", "conditions")
SOTA_MODES = ("sota",)
""" The smallest change of a score that is a win or a loss. A smaller change is a tie. """
EPSILON = 1e-9
METRIC = {"draco": "normalized", "researchrubrics": "weighted_compliance"}
LENGTH_CLASSES = ("longer", "shorter", "equal")
""" The name of the count of each outcome in the result of a comparison. """
OUTCOMES = {"win": "wins", "loss": "losses", "tie": "ties"}
COUNTS = ("attempted", "completed", "graded")
""" The counts of the agreement of two judges on one task and on one benchmark. """
AGREEMENT = ("criteria", "same", "judge_met", "reference_met", "both_met", "both_not_met", "judge_met_only", "reference_met_only", "reference_without_verdict")
""" The tolerance of the regrade of the stored baseline reports: the score of the judge is within three points of the recorded score. """
REGRADE_TOLERANCE = 0.03
JUDGE = ("name", "family", "model", "judge_sha256")


def outcome_of(change: float) -> str:
    return "win" if change > EPSILON else "loss" if change < -EPSILON else "tie"


def kappa(criteria: int, same: int, first_met: int, second_met: int) -> float | None:
    """
    The kappa of Cohen for two judges on `criteria` criteria. `same` is the count on which the two agree. `first_met`
    and `second_met` are the counts that each judge states as met. The result is `None` without criteria, or when the
    agreement that chance gives is 1.
    """
    if not criteria:
        return None
    expected = (first_met * second_met + (criteria - first_met) * (criteria - second_met)) / criteria**2
    # The addition of zero changes a negative zero into zero.
    return None if expected == 1 else round((same / criteria - expected) / (1 - expected), 4) + 0.0


def _mean(values) -> float | None:
    values = list(values)
    return round(sum(values) / len(values), 4) if values else None


def _median(values) -> float | None:
    ordered = sorted(values)
    if not ordered:
        return None
    middle = len(ordered) // 2
    return ordered[middle] if len(ordered) % 2 else (ordered[middle - 1] + ordered[middle]) / 2


def side_of(run: dict, registry: Registry) -> dict:
    """ What a comparison needs to know about the system that wrote the reports of a batch. """
    side = {name: run[name] for name in SIDE if run.get(name) is not None}
    side["writer_family"] = run.get("writer_family") or judges.family_of(run.get("writer_label"), registry)
    return side


def verdict_key(entry, record: dict, report_sha256: str) -> dict[str, str]:
    """ The key of the verdicts of one task that count for the judge of `record`. """
    return {"report_sha256": report_sha256, "rubric_sha256": grading.rubric_sha256(entry), "judge": record["name"], "judge_sha256": record["judge_sha256"]}


def tasks_of(directory, manifest=None, cache=None, limit: int | None = None) -> list:
    """ The tasks of the batch in `directory` as `(benchmark, pin, task)`, read again from the manifest that names them. """
    run = batch.read_json(Path(directory) / batch.RUN_FILE)
    return batch.tasks_of_run(run, manifest or batch.MANIFESTS / "development-v1.json", cache or batch.DEFAULT_CACHE, limit)


def score_batch(directory, *, judge: str | None = None, manifest=None, cache=None, limit: int | None = None, registry: Registry | None = None) -> dict:
    """
    The scores of the batch in `directory`, from the verdict records of the judge `judge`. Without `judge`, it is the
    judge that the record of the batch names. The manifest, the cache and the limit must give the tasks of the batch.
    The judge must have the configuration that it had when it graded the batch: a verdict of another configuration is
    not a verdict of the judge.
    """
    registry = registry if registry is not None else Registry()
    output = Path(directory)
    run = batch.read_json(output / batch.RUN_FILE)
    name = judge or (run.get("judge") or {}).get("name")
    if not name:
        raise ValueError(f"The batch {output} names no judge. Pass --judge.")
    record = judges.record_of(name, registry)
    stated = run.get("judge") or {}
    if stated.get("name") == name and stated.get("judge_sha256") != record["judge_sha256"]:
        raise ValueError(
            f"The batch {output} holds verdicts of {name} with the configuration {stated.get('judge_sha256')}, and eval/judges.json states {record['judge_sha256']}. "
            "The configuration of the judge changed. Grade the reports again."
        )
    entries = tasks_of(output, manifest, cache, limit)
    results = {f"{result['benchmark']}:{result['id']}": result for result in batch.read_json(output / batch.TASKS_FILE)}
    summary_file = output / batch.SUMMARY_FILE
    return {
        "version": VERSION,
        "scoring_version": scoring.SCORING_VERSION,
        "batch": str(output),
        "judge": record,
        "human_check": registry["human_check"],
        "side": side_of(run, registry),
        "summary": batch.read_json(summary_file) if summary_file.is_file() else None,
        "benchmarks": {benchmark: score_benchmark(benchmark, [entry for entry in entries if entry[0] == benchmark], results, output, record) for benchmark in sorted({entry[0] for entry in entries})},
    }


def score_benchmark(benchmark: str, entries, results: dict, output, record: dict) -> dict:
    """
    The scores of the tasks of one benchmark. A verdict counts only when its last record has the key of the stored
    report, of the rubric and of the judge. A task is `graded` when each of its criteria has such a verdict.
    """
    counts = {"total": len(entries), "attempted": 0, "completed": 0, "graded": 0, "incomplete": 0, "not_graded": 0}
    rows, graded = [], []
    spend = {"known_usd": 0.0, "unknown_usd": 0.0}
    seconds = []
    for entry in entries:
        _, _, task = entry
        result = results.get(f"{benchmark}:{task.id}")
        status = result["status"] if result else batch.NOT_ADMITTED
        counts["attempted"] += status != batch.NOT_ADMITTED
        counts["completed"] += status == batch.COMPLETED
        # The spend of the grading stage is that of the results of the tasks, so a call that failed stays in it.
        if result and result.get("grading") is not None:
            spend["known_usd"] = round(spend["known_usd"] + (result["grading"]["known_usd"] or 0.0), 6)
            spend["unknown_usd"] = round(spend["unknown_usd"] + (result["grading"]["unknown_usd"] or 0.0), 6)
        row = {"id": task.id, "row": task.row, "status": status, "grading": batch.NOT_GRADED, "report_sha256": None, "characters": 0, "words": 0, "criteria": len(task.criteria), "judged": 0, "verdicts": {}}
        report = batch.file_of(output, batch.REPORTS, benchmark, task.id, ".md")
        text = report.read_text(encoding="utf-8") if report.is_file() else ""
        if text:
            digest = hashlib.sha256(report.read_bytes()).hexdigest()
            stored = grading.stored_verdicts(grading.verdict_path(output, benchmark, task.id), verdict_key(entry, record, digest))
            row.update(report_sha256=digest, characters=len(text), words=len(text.split()))
            # A record of a criterion that is not in the task counts in no score.
            row["verdicts"] = {criterion.id: stored[criterion.id]["met"] for criterion in task.criteria if criterion.id in stored}
            row["judged"] = len(row["verdicts"])
            seconds += [item["duration_seconds"] for item in stored.values() if isinstance(item.get("duration_seconds"), (int, float))]
        # A task without criteria has no score.
        complete = bool(task.criteria) and row["judged"] == len(task.criteria)
        row["grading"] = batch.GRADED if complete else batch.INCOMPLETE if row["judged"] else batch.NOT_GRADED
        counts[row["grading"]] += 1
        if complete:
            row.update(scoring.score_task(task, row["verdicts"]))
            graded.append(row)
        rows.append(row)
    return {
        "benchmark": benchmark,
        "metric": METRIC[benchmark],
        "tasks": counts,
        # The totals are the means of the tasks that the judge graded without a missing verdict.
        "totals": scoring.totals(benchmark, graded),
        "grading_spend_usd": spend,
        "grading_latency_seconds": batch.distribution(seconds),
        "per_task": rows,
    }


def compare(baseline: dict, candidate: dict, *, registry: Registry | None = None, allow_same_family: bool = False) -> dict:
    """
    The comparison of the scores of two batches. `baseline` and `candidate` are the results of `score_batch`. The two
    sides need the same scoring version and the same judge.
    """
    registry = registry if registry is not None else Registry()
    if baseline["scoring_version"] != candidate["scoring_version"]:
        raise ValueError(f"The two sides have scores of different versions: {baseline['scoring_version']} and {candidate['scoring_version']}.")
    first, second = baseline["judge"], candidate["judge"]
    if (first["name"], first["judge_sha256"]) != (second["name"], second["judge_sha256"]):
        raise ValueError(f"The two sides have different judges: {first['name']} and {second['name']}. The comparison needs one judge for the two sides.")
    sides = {"baseline": baseline["side"], "candidate": candidate["side"]}
    return {
        "version": VERSION,
        "scoring_version": baseline["scoring_version"],
        "batches": {"baseline": baseline["batch"], "candidate": candidate["batch"]},
        "judge": {name: first[name] for name in JUDGE},
        "human_check": baseline["human_check"],
        "sides": sides,
        "cross_family": cross_family_of(first, sides, allow_same_family=allow_same_family),
        "benchmarks": {
            benchmark: compare_benchmark(benchmark, baseline["benchmarks"][benchmark], candidate["benchmarks"][benchmark])
            for benchmark in baseline["benchmarks"]
            if benchmark in candidate["benchmarks"]
        },
    }


def cross_family_of(judge: dict, sides: dict, *, allow_same_family: bool) -> dict:
    """ The check of the family of the judge against the family of the SOTA writer of each side. """
    frontier = [name for name, side in sides.items() if side.get("writer_mode") in SOTA_MODES]
    families = {name: sides[name].get("writer_family") for name in frontier}
    unknown = [name for name, family in families.items() if family is None]
    same = [name for name, family in families.items() if family == judge["family"]]
    if not allow_same_family:
        if same:
            raise ValueError(
                f"The judge {judge['name']} is of the family {judge['family']}, and that is the family of the SOTA writer of the {', '.join(same)} side. "
                "A comparison with a SOTA writer needs a judge of another family (spec.md §13.3). Pass --allow-same-family for a comparison that states that it is not."
            )
        if unknown:
            raise ValueError(
                f"The family of the SOTA writer of the {', '.join(unknown)} side is unknown: {', '.join(str(sides[name].get('writer_label')) for name in unknown)}. "
                "Give that batch a writer label that names its model family."
            )
    return {"required": bool(frontier), "ok": not same, "judge_family": judge["family"], "sota_sides": frontier, "sota_writer_families": families, "same_family_allowed": bool(same)}


def _task_side(row: dict, metric: str) -> dict:
    """ The result of one task on one side. """
    side = {name: row[name] for name in ("status", "grading", "words")}
    if row["grading"] == batch.GRADED:
        side.update(score=row[metric], pass_rate=row["pass_rate"], sections=row.get("sections"))
    return side


def compare_benchmark(benchmark: str, baseline: dict, candidate: dict) -> dict:
    """ The comparison of one benchmark. The scores, the wins and the losses are on the tasks that the two sides graded. """
    metric = METRIC[benchmark]
    before = {row["id"]: row for row in baseline["per_task"]}
    after = {row["id"]: row for row in candidate["per_task"]}
    order = list(before) + [task_id for task_id in after if task_id not in before]
    per_task, both, apart = [], [], []
    for task_id in order:
        first, second = before.get(task_id), after.get(task_id)
        row = {"id": task_id, "row": (first or second)["row"], "baseline": _task_side(first, metric) if first else None, "candidate": _task_side(second, metric) if second else None}
        if first is not None and second is not None and first["grading"] == second["grading"] == batch.GRADED:
            change = round(second[metric] - first[metric], 6)
            row.update(change=change, outcome=outcome_of(change))
            both.append((first, second))
        else:
            # A task that one side did not grade, or did not run, takes part in no score.
            row.update(change=None, outcome=None)
            apart.append({"id": task_id, "baseline": first["grading"] if first else "absent", "candidate": second["grading"] if second else "absent"})
        per_task.append(row)
    first_scores = scoring.totals(benchmark, [first for first, _ in both])
    second_scores = scoring.totals(benchmark, [second for _, second in both])
    outcomes = [row["outcome"] for row in per_task]
    names = sorted(set(first_scores["sections"]) | set(second_scores["sections"]))
    return {
        "benchmark": benchmark,
        "tasks": {
            "baseline": baseline["tasks"],
            "candidate": candidate["tasks"],
            "both_graded": len(both),
            "change": {name: candidate["tasks"][name] - baseline["tasks"][name] for name in COUNTS},
            "not_graded_on_the_two_sides": apart,
        },
        "scores": {
            "metric": metric,
            "baseline": first_scores["score"],
            "candidate": second_scores["score"],
            "change": round(second_scores["score"] - first_scores["score"], 6),
            "wins": outcomes.count("win"),
            "losses": outcomes.count("loss"),
            "ties": outcomes.count("tie"),
            "pass_rate": {
                "baseline": first_scores["pass_rate"],
                "candidate": second_scores["pass_rate"],
                "change": round(second_scores["pass_rate"] - first_scores["pass_rate"], 6),
            },
            "sections": {
                name: {
                    "baseline": first_scores["sections"].get(name, 0.0),
                    "candidate": second_scores["sections"].get(name, 0.0),
                    "change": round(second_scores["sections"].get(name, 0.0) - first_scores["sections"].get(name, 0.0), 6),
                }
                for name in names
            },
        },
        "length": length_control(per_task),
        "per_task": per_task,
    }


def length_control(per_task: list[dict]) -> dict:
    """
    The length of the reports with the scores, on the tasks that the two sides graded. The change at equal length is
    the point where the line of the change of the score on the logarithm of the ratio of the lengths meets a ratio of
    1. The correlation is the coefficient of Pearson of these two variables. Each one is `None` when the tasks are too
    few to state it. `length_ratio` is the range of the ratio of the lengths in the tasks. `equal_length_in_sample` is
    `False` when that range has no ratio of 1, so the change at equal length is an extrapolation.
    """
    pairs = [(row["baseline"]["words"], row["candidate"]["words"], row["change"]) for row in per_task if row["outcome"] is not None]
    if not pairs:
        return {"tasks": 0}
    first, second, changes = [list(column) for column in zip(*pairs)]
    # A report of one word is the shortest that a judge can grade, so the logarithm is stated for each report.
    ratios = [math.log(max(candidate, 1) / max(baseline, 1)) for baseline, candidate in zip(first, second)]
    mean_x, mean_y = sum(ratios) / len(pairs), sum(changes) / len(pairs)
    spread_x = sum((value - mean_x) ** 2 for value in ratios)
    spread_y = sum((value - mean_y) ** 2 for value in changes)
    covariance = sum((value - mean_x) * (change - mean_y) for value, change in zip(ratios, changes))
    pearson = round(covariance / math.sqrt(spread_x * spread_y), 4) if len(pairs) >= 3 and spread_x > 0 and spread_y > 0 else None
    slope = covariance / spread_x if spread_x > 0 else 0.0
    # The change at equal length is an extrapolation when no report of the candidate has the length of its baseline.
    span = [round(math.exp(value), 4) for value in ratios]
    classes = dict.fromkeys(LENGTH_CLASSES, 0)
    by_class = {name: {"wins": 0, "losses": 0, "ties": 0} for name in LENGTH_CLASSES}
    for row in per_task:
        if row["outcome"] is not None:
            length = LENGTH_CLASSES[0] if row["candidate"]["words"] > row["baseline"]["words"] else LENGTH_CLASSES[1] if row["candidate"]["words"] < row["baseline"]["words"] else LENGTH_CLASSES[2]
            classes[length] += 1
            by_class[length][OUTCOMES[row["outcome"]]] += 1
    return {
        "tasks": len(pairs),
        "baseline": {"mean_words": _mean(first), "median_words": _median(first)},
        "candidate": {"mean_words": _mean(second), "median_words": _median(second)},
        "mean_change_of_words": round(_mean(second) - _mean(first), 4),
        "classes": classes,
        "outcomes_by_class": by_class,
        "pearson_ln_length_ratio_change": pearson,
        "change_at_equal_length": round(mean_y - slope * mean_x, 6),
        "length_ratio": {"min": min(span), "max": max(span)},
        "equal_length_in_sample": min(span) <= 1 <= max(span),
    }


def agreement_batch(scores: dict, references: dict[str, dict[str, Path]], entries, *, tolerance: float = REGRADE_TOLERANCE) -> dict:
    """
    The agreement of the judge of `scores` with reference judges, on the criteria that the two judged, and the regrade
    of the reports against the recorded score of each reference. `references` maps a benchmark to `{name of the
    reference: directory}`. A directory holds verdict files in the layout of the stored upstream results,
    `<task id>.jsonl`. `entries` gives the rubric of each task of the batch. A record of a reference that states no
    verdict stays out of the agreement.
    """
    judge = scores["judge"]
    rubrics: dict[str, dict] = {}
    for benchmark, _, task in entries:
        rubrics.setdefault(benchmark, {})[task.id] = task
    result = {
        "version": VERSION,
        "batch": scores["batch"],
        "judge": {name: judge[name] for name in JUDGE},
        "scoring_version": scores["scoring_version"],
        "tolerance": tolerance,
        "benchmarks": {
            benchmark: {
                "references": {
                    name: agreement_with(scores["benchmarks"].get(benchmark, {}), Path(directory), rubrics.get(benchmark, {}), tolerance=tolerance)
                    for name, directory in stated.items()
                }
            }
            for benchmark, stated in references.items()
        },
    }
    # The references of one benchmark among themselves: their agreement is the point of comparison for the judge.
    for benchmark, stated in references.items():
        result["benchmarks"][benchmark]["reference_pairs"] = [
            agreement_between_references(benchmark, first, Path(stated[first]), second, Path(stated[second]), rubrics.get(benchmark, {})) for first, second in itertools.combinations(stated, 2)
        ]
    return result


def agreement_between_references(benchmark: str, first: str, first_directory, second: str, second_directory, rubrics: dict) -> dict:
    """
    Two reference judges on one benchmark: their agreement on the criteria that the two state a verdict for, and their
    scores on the tasks that the two scored. A criterion without a verdict counts as not met in the two scores.
    """
    rows = [{"id": task_id, "row": rubrics[task_id].row, "grading": batch.GRADED, "verdicts": verdicts} for task_id, verdicts in _reference_verdicts(benchmark, first_directory, rubrics).items()]
    measured = agreement_with({"benchmark": benchmark, "metric": METRIC.get(benchmark), "per_task": rows}, second_directory, rubrics, tolerance=0.0)
    regrade = measured["regrade"]
    return {
        "first": first,
        "second": second,
        **{name: measured[name] for name in ("tasks", "criteria", "same", "agreement", "kappa")},
        "first_met": measured["judge_met"],
        "second_met": measured["reference_met"],
        "scores": {
            "tasks": regrade["tasks"]["compared"],
            "first": {name: regrade["judge"][name] for name in ("score", "pass_rate", "sections")},
            "second": {name: regrade["recorded"][name] for name in ("score", "pass_rate", "sections")},
            "difference": regrade["difference"],
        },
    }


def _reference_verdicts(benchmark: str, directory, rubrics: dict) -> dict[str, dict[str, bool]]:
    """ The verdicts that a reference judge states, by task and by criterion. A record that states no verdict stays out. """
    verdicts = {}
    for scored in scoring.score_verdict_files(benchmark, list(rubrics.values()), directory)["tasks"]:
        records = _records_of(Path(directory) / f"{scored['id']}.jsonl")
        stated = {criterion_id: bool(record["met"]) for criterion_id, record in records.items() if scoring.is_verdict(record)}
        if stated:
            verdicts[scored["id"]] = stated
    return verdicts


def agreement_with(benchmark: dict, directory, rubrics: dict, *, tolerance: float) -> dict:
    """
    The agreement of the judge with one reference judge on one benchmark, and the regrade against that reference.

    - The agreement is on the criteria that the two judged.
    - The regrade is on the tasks that the judge graded and that the reference scored. The recorded score of the
      reference counts a criterion without a verdict as not met, as the upstream scorer does. `recorded` and `judge`
      are the means on those tasks.
    - `on_verdicts` is the regrade on the tasks where the reference states a verdict for each criterion. There the two
      scores are on the same criteria.

    `rubrics` maps the identifier of a task of the benchmark to its rubric.
    """
    name, metric = benchmark.get("benchmark"), benchmark.get("metric")
    rows = {row["id"]: row for row in benchmark.get("per_task", []) if row["grading"] == batch.GRADED}
    totals = {"tasks": 0, **dict.fromkeys(AGREEMENT, 0)}
    compared, stated, per_task, without = [], [], [], []
    not_graded = []
    for recorded in scoring.score_verdict_files(name, list(rubrics.values()), directory)["tasks"] if rubrics else []:
        row = rows.get(recorded["id"])
        if row is None:
            not_graded.append(recorded["id"])
            continue
        compared.append((row, recorded))
        reference = _records_of(Path(directory) / f"{row['id']}.jsonl")
        task = {"tasks": 1, **dict.fromkeys(AGREEMENT, 0)}
        verdicts = {}
        for criterion_id, met in row["verdicts"].items():
            record = reference.get(criterion_id)
            if record is None:
                continue
            if not scoring.is_verdict(record):
                task["reference_without_verdict"] += 1
                continue
            verdicts[criterion_id] = bool(record["met"])
            task["judge_met"] += met
            task["reference_met"] += verdicts[criterion_id]
            task["criteria"] += 1
            task["same"] += met == verdicts[criterion_id]
            task["both_met" if met and verdicts[criterion_id] else "both_not_met" if not met and not verdicts[criterion_id] else "judge_met_only" if met else "reference_met_only"] += 1
        per_task.append({"id": row["id"], **task, "agreement": _ratio(task["same"], task["criteria"]), "kappa": kappa(task["criteria"], task["same"], task["judge_met"], task["reference_met"])})
        for member in totals:
            totals[member] += task[member]
        if len(verdicts) == len(row["verdicts"]):
            stated.append((row, scoring.score_task(rubrics[row["id"]], verdicts)))
        else:
            without.append({"id": row["id"], "criteria": [criterion.id for criterion in rubrics[row["id"]].criteria if criterion.id not in verdicts]})
    judge = [scoring.score_task(rubrics[row["id"]], row["verdicts"]) for row, _ in compared]
    return {
        **totals,
        "agreement": _ratio(totals["same"], totals["criteria"]),
        "kappa": kappa(totals["criteria"], totals["same"], totals["judge_met"], totals["reference_met"]),
        "per_task": per_task,
        "regrade": {
            "metric": metric,
            "tolerance": tolerance,
            "tasks": {
                "judge_graded": len(rows),
                "compared": len(compared),
                "judge_not_graded": not_graded,
                "reference_without_a_verdict": without,
            },
            **_against(name, metric, judge, [other for _, other in compared], tolerance),
            "per_task": [
                {"id": row["id"], "row": row["row"], "judge": mine[metric], "recorded": other[metric], "change": round(mine[metric] - other[metric], 6)}
                for (row, other), mine in zip(compared, judge)
            ],
            "on_verdicts": {
                "tasks": len(stated),
                **_against(name, metric, [scoring.score_task(rubrics[row["id"]], row["verdicts"]) for row, _ in stated], [other for _, other in stated], tolerance),
            },
        },
    }


def _against(benchmark: str, metric: str, judge: list, reference: list, tolerance: float) -> dict:
    """
    The regrade of the reports against a reference, on the same tasks: the mean scores of the judge and of the
    reference, their difference and whether it is within `tolerance`. The result is `None` without a task.
    """
    mine, other = scoring.totals(benchmark, judge), scoring.totals(benchmark, reference)
    changes = [first[metric] - second[metric] for first, second in zip(judge, reference)]
    sections = sorted(set(mine["sections"]) | set(other["sections"]))
    return {
        "metric": metric,
        "judge": mine,
        "recorded": other,
        "difference": round(mine["score"] - other["score"], 6) if judge else None,
        "within_tolerance": abs(mine["score"] - other["score"]) <= tolerance + EPSILON if judge else None,
        "pass_rate_difference": round(mine["pass_rate"] - other["pass_rate"], 6) if judge else None,
        "sections": {section: {"judge": mine["sections"].get(section, 0.0), "recorded": other["sections"].get(section, 0.0), "difference": round(mine["sections"].get(section, 0.0) - other["sections"].get(section, 0.0), 6) if judge else None} for section in sections},
        "judge_higher": sum(change > EPSILON for change in changes),
        "judge_lower": sum(change < -EPSILON for change in changes),
        "same": sum(abs(change) <= EPSILON for change in changes),
    }


def _regrade_lines(label: str, count: int, against: dict, tolerance: float) -> list[str]:
    """ The lines of one part of a regrade. """
    if not count:
        return [f"  {label}: no task that the two judges scored."]
    verdict = "within" if against["within_tolerance"] else "outside"
    lines = [
        f"  {label} on {_count(count, 'task')}: {against['metric']} of the judge {_number(against['judge']['score'])}, of the reference {_number(against['recorded']['score'])}, "
        f"difference {_number(against['difference'], sign=True)} ({verdict} the tolerance {_number(tolerance, digits=2)}). "
        f"Pass rate {_number(against['judge']['pass_rate'])} against {_number(against['recorded']['pass_rate'])} ({_number(against['pass_rate_difference'], sign=True)}). "
        f"Tasks where the judge states a higher score {against['judge_higher']}, a lower score {against['judge_lower']}, the same score {against['same']}."
    ]
    if against["sections"]:
        lines.append("  Sections: " + ", ".join(f"{name} {_number(member['judge'])} against {_number(member['recorded'])} ({_number(member['difference'], sign=True)})" for name, member in against["sections"].items()) + ".")
    return lines


def agreement_lines(result: dict) -> list[str]:
    """ The agreement and the regrade as lines that a person reads. Each reference is apart. """
    judge = result["judge"]
    lines = [f"Judge {judge['name']} ({judge['family']}). Scoring {result['scoring_version']}. Batch {result['batch']}.", f"The tolerance of a regrade is {_number(result['tolerance'], digits=2)}."]
    for benchmark, stated in result["benchmarks"].items():
        for pair in stated["reference_pairs"]:
            lines.append(f"  The references {pair['first']} and {pair['second']} agree on {_number(pair['agreement'])} of {pair['criteria']} criteria (kappa {_number(pair['kappa'])}).")
            scores = pair["scores"]
            if scores["tasks"]:
                lines.append(
                    f"  Their {METRIC[benchmark]} on {_count(scores['tasks'], 'task')} of the two is {_number(scores['first']['score'])} and {_number(scores['second']['score'])} "
                    f"({_number(scores['difference'], sign=True)})."
                )
        for name, measured in stated["references"].items():
            regrade, tasks = measured["regrade"], measured["regrade"]["tasks"]
            lines.append(f"{benchmark}: reference {name}.")
            lines.append(
                f"  Agreement on {_count(measured['criteria'], 'criterion', 'criteria')} of {_count(measured['tasks'], 'task')}: {_number(measured['agreement'])}. Kappa {_number(measured['kappa'])}. "
                f"The judge states {measured['judge_met']} criteria as met, the reference {measured['reference_met']}."
            )
            lines += _regrade_lines("Regrade against the recorded score", tasks["compared"], regrade, result["tolerance"])
            if tasks["reference_without_a_verdict"]:
                # The recorded score of the upstream scorer counts each of these criteria as not met.
                lines.append("  The reference states no verdict for " + ", ".join(f"{_count(len(item['criteria']), 'criterion', 'criteria')} of {item['id']}" for item in tasks["reference_without_a_verdict"]) + ".")
            lines += _regrade_lines("Regrade on the verdicts of the reference", regrade["on_verdicts"]["tasks"], regrade["on_verdicts"], result["tolerance"])
            if tasks["judge_not_graded"]:
                lines.append("  Tasks that the judge did not grade: " + ", ".join(tasks["judge_not_graded"]) + ".")
    return lines


def _records_of(path) -> dict[str, dict]:
    """ The last record of each criterion in a verdict file. The function reads the file and changes nothing in it. """
    records: dict[str, dict] = {}
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if line.strip():
            record = json.loads(line)
            records[record["criterion_id"]] = record
    return records


def _ratio(numerator: int, denominator: int) -> float | None:
    return round(numerator / denominator, 4) if denominator else None


def report_lines(result: dict) -> list[str]:
    """ The comparison as lines that a person reads. The two benchmarks are apart. """
    lines = [f"Judge {result['judge']['name']} ({result['judge']['family']}). Scoring {result['scoring_version']}."]
    for name, side in result["sides"].items():
        system = side.get("system") or {}
        lines.append(
            f"{name}: {system.get('name', 'reports')} in {result['batches'][name]}. Batch {side.get('batch_id')}. "
            f"Writer mode {side.get('writer_mode', 'not stated')}, writer {side.get('writer_label', 'not stated')}."
        )
    cross = result["cross_family"]
    if not cross["required"]:
        lines.append("Cross-family check: no side has a SOTA writer, so the comparison needs no judge of another family.")
    else:
        lines.append(
            f"Cross-family check: the judge is {'of the same family as' if not cross['ok'] else 'of another family than'} the SOTA writer of the "
            f"{', '.join(cross['sota_sides'])} side."
        )
    for benchmark, compared in result["benchmarks"].items():
        scores, tasks, length = compared["scores"], compared["tasks"], compared["length"]
        lines.append(f"{benchmark}: {_count(tasks['both_graded'], 'task')} graded on the two sides.")
        lines.append(
            f"  Tasks: attempted {tasks['baseline']['attempted']} -> {tasks['candidate']['attempted']}, "
            f"completed {tasks['baseline']['completed']} -> {tasks['candidate']['completed']}, "
            f"graded {tasks['baseline']['graded']} -> {tasks['candidate']['graded']}."
        )
        lines.append(
            f"  {scores['metric']}: {_number(scores['baseline'])} -> {_number(scores['candidate'])} ({_number(scores['change'], sign=True)}). "
            f"Wins {scores['wins']}, losses {scores['losses']}, ties {scores['ties']}. "
            f"Pass rate: {_number(scores['pass_rate']['baseline'])} -> {_number(scores['pass_rate']['candidate'])} ({_number(scores['pass_rate']['change'], sign=True)})."
        )
        if scores["sections"]:
            lines.append("  Sections: " + ", ".join(f"{name} {_number(member['baseline'])} -> {_number(member['candidate'])} ({_number(member['change'], sign=True)})" for name, member in scores["sections"].items()) + ".")
        if length["tasks"]:
            lines.append(
                f"  Length: mean words {_number(length['baseline']['mean_words'], digits=1)} -> {_number(length['candidate']['mean_words'], digits=1)} "
                f"({_number(length['mean_change_of_words'], sign=True, digits=1)}). Reports longer {length['classes']['longer']}, "
                f"shorter {length['classes']['shorter']}, equal {length['classes']['equal']}. "
                f"Ratio of the lengths from {length['length_ratio']['min']} to {length['length_ratio']['max']}. "
                f"Change at equal length {_number(length['change_at_equal_length'], sign=True)}"
                + ("" if length["equal_length_in_sample"] else ", an extrapolation because no task has a ratio near 1") + ". "
                f"Correlation of the change with the length ratio: {_number(length['pearson_ln_length_ratio_change'])}."
            )
        if tasks["not_graded_on_the_two_sides"]:
            lines.append("  Tasks in no score: " + ", ".join(f"{item['id']} ({item['baseline']} / {item['candidate']})" for item in tasks["not_graded_on_the_two_sides"]) + ".")
    return lines


def _count(count: int, noun: str, plural: str | None = None) -> str:
    """ A count with its noun: `1 task`, `2 tasks`, `1 criterion`, `3 criteria`. """
    return f"{count} {noun if count == 1 else plural or noun + 's'}"


def _number(value, *, sign: bool = False, digits: int = 4) -> str:
    return "none" if value is None else f"{value:+.{digits}f}" if sign else f"{value:.{digits}f}"
