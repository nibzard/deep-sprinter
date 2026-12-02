"""The results of a batch: its scores, the comparison of two batches, and the agreement of two judges (T043).

`score_batch` reads the verdict records of one judge in the directory of a batch. The two benchmarks stay apart. A
task counts in the totals only when the judge gave a verdict for each of its criteria, and each verdict has the key of
the stored report of that task.

`compare` compares two scores task by task, on the tasks that the two sides graded. It states the changes, the wins
and the losses, the completed and the attempted tasks, and the scores with the length of the reports. A side with a
SOTA writer needs a judge of another family than that writer (spec.md §13.3).

`agreement_batch` measures the agreement of the judge of a batch with reference judges, on the criteria that the two
judged.
"""

import hashlib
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
COUNTS = ("attempted", "completed", "graded")
""" The counts of the agreement of two judges on one task and on one benchmark. """
AGREEMENT = ("criteria", "same", "judge_met", "reference_met", "both_met", "both_not_met", "judge_met_only", "reference_met_only", "reference_without_verdict")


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
    return None if expected == 1 else round((same / criteria - expected) / (1 - expected), 4)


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


def score_batch(directory, *, judge: str | None = None, manifest=None, cache=None, limit: int | None = None, registry: Registry | None = None) -> dict:
    """
    The scores of the batch in `directory`, from the verdict records of the judge `judge`. Without `judge`, it is the
    judge that the record of the batch names. The manifest, the cache and the limit must give the tasks of the batch.
    """
    registry = registry if registry is not None else Registry()
    output = Path(directory)
    run = batch.read_json(output / batch.RUN_FILE)
    name = judge or (run.get("judge") or {}).get("name")
    if not name:
        raise ValueError(f"The batch {output} names no judge. Pass --judge.")
    record = judges.record_of(name, registry)
    entries = batch.tasks_of_run(run, manifest or batch.MANIFESTS / "development-v1.json", cache or batch.DEFAULT_CACHE, limit)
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
            spend["known_usd"] = round(spend["known_usd"] + sum(item.get("known_cost_usd") or 0.0 for item in stored.values()), 6)
            spend["unknown_usd"] = round(spend["unknown_usd"] + sum(item.get("estimated_cost_usd") or 0.0 for item in stored.values()), 6)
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
        "judge": {name: first[name] for name in ("name", "family", "model", "judge_sha256")},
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
    few to state it.
    """
    pairs = [(row["baseline"]["words"], row["candidate"]["words"], row["change"]) for row in per_task if row["outcome"] is not None]
    if not pairs:
        return {"tasks": 0}
    first, second, changes = [list(column) for column in zip(*pairs)]
    # A report of one word is the shortest that a judge can grade, so the logarithm is stated for each report.
    ratios = [math.log(max(candidate, 1) / max(baseline, 1)) for baseline, candidate in zip(first, second)]
    mean_x, mean_y = _mean(ratios), _mean(changes)
    spread_x = sum((value - mean_x) ** 2 for value in ratios)
    spread_y = sum((value - mean_y) ** 2 for value in changes)
    covariance = sum((value - mean_x) * (change - mean_y) for value, change in zip(ratios, changes))
    pearson = round(covariance / math.sqrt(spread_x * spread_y), 4) if len(pairs) >= 3 and spread_x > 0 and spread_y > 0 else None
    slope = covariance / spread_x if spread_x > 0 else 0.0
    classes = dict.fromkeys(LENGTH_CLASSES, 0)
    by_class = {name: {"wins": 0, "losses": 0, "ties": 0} for name in LENGTH_CLASSES}
    for row in per_task:
        if row["outcome"] is not None:
            length = LENGTH_CLASSES[0] if row["candidate"]["words"] > row["baseline"]["words"] else LENGTH_CLASSES[1] if row["candidate"]["words"] < row["baseline"]["words"] else LENGTH_CLASSES[2]
            classes[length] += 1
            by_class[length][row["outcome"] + "s"] += 1
    return {
        "tasks": len(pairs),
        "baseline": {"mean_words": _mean(first), "median_words": _median(first)},
        "candidate": {"mean_words": _mean(second), "median_words": _median(second)},
        "mean_change_of_words": round(_mean(second) - _mean(first), 4),
        "classes": classes,
        "outcomes_by_class": by_class,
        "pearson_ln_length_ratio_change": pearson,
        "change_at_equal_length": round(mean_y - slope * mean_x, 6),
    }


def agreement_batch(scores: dict, references: dict[str, dict[str, Path]]) -> dict:
    """
    The agreement of the judge of `scores` with reference judges, on the tasks that the two judged. `references` maps
    a benchmark to `{name of the reference: directory}`. A directory holds verdict files in the layout of the stored
    upstream results, `<task id>.jsonl`. A record of a reference that states no verdict stays out of the measurement.
    """
    judge = scores["judge"]
    return {
        "version": VERSION,
        "judge": {name: judge[name] for name in ("name", "family", "model", "judge_sha256")},
        "benchmarks": {
            benchmark: {
                "references": {
                    name: agreement_with(scores["benchmarks"].get(benchmark, {}), Path(directory)) for name, directory in stated.items()
                }
            }
            for benchmark, stated in references.items()
        },
    }


def agreement_with(benchmark: dict, directory) -> dict:
    """ The agreement of the judge with one reference judge on one benchmark, on the criteria that the two judged. """
    totals = {"tasks": 0, **dict.fromkeys(AGREEMENT, 0)}
    per_task = []
    for row in benchmark.get("per_task", []):
        path = Path(directory) / f"{row['id']}.jsonl"
        if row["grading"] != batch.GRADED or not path.is_file():
            continue
        reference = _records_of(path)
        task = {"tasks": 1, **dict.fromkeys(AGREEMENT, 0)}
        for criterion_id, met in row["verdicts"].items():
            record = reference.get(criterion_id)
            if record is None:
                continue
            if not scoring.is_verdict(record):
                task["reference_without_verdict"] += 1
                continue
            stated = bool(record["met"])
            task["judge_met"] += met
            task["reference_met"] += stated
            task["criteria"] += 1
            task["same"] += met == stated
            task["both_met" if met and stated else "both_not_met" if not met and not stated else "judge_met_only" if met else "reference_met_only"] += 1
        per_task.append({"id": row["id"], **task, "agreement": _ratio(task["same"], task["criteria"]), "kappa": kappa(task["criteria"], task["same"], task["judge_met"], task["reference_met"])})
        for name in totals:
            totals[name] += task[name]
    return {**totals, "agreement": _ratio(totals["same"], totals["criteria"]), "kappa": kappa(totals["criteria"], totals["same"], totals["judge_met"], totals["reference_met"]), "per_task": per_task}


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
        lines.append(f"{benchmark}: {tasks['both_graded']} tasks graded on the two sides.")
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
                f"shorter {length['classes']['shorter']}, equal {length['classes']['equal']}. Change at equal length {_number(length['change_at_equal_length'], sign=True)}. "
                f"Correlation of the change with the length ratio: {_number(length['pearson_ln_length_ratio_change'])}."
            )
        if tasks["not_graded_on_the_two_sides"]:
            lines.append("  Tasks in no score: " + ", ".join(f"{item['id']} ({item['baseline']} / {item['candidate']})" for item in tasks["not_graded_on_the_two_sides"]) + ".")
    return lines


def _number(value, *, sign: bool = False, digits: int = 4) -> str:
    return "none" if value is None else f"{value:+.{digits}f}" if sign else f"{value:.{digits}f}"
