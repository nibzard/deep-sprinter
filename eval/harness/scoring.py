"""The scores of a benchmark task from the verdicts of a judge on its criteria.

A verdict states whether a report meets one criterion. A criterion without a verdict counts as not met. The formulas
are those of the upstream evaluator (`docs/upstream-inventory.md`, section 7.2):

- ResearchRubrics: the weighted compliance is the sum of the weights of the criteria that are met over the sum of the
  positive weights. It is not clamped. The pass rate is the count of criteria that are met over the count of criteria.
- DRACO: the normalized score is the same ratio, in the range from 0 to 1. A criterion with a negative weight counts
  as passed when the report does not meet it. Each section has its own normalized score.
"""

import json
from pathlib import Path

from .datasets import Criterion, Task

SCORING_VERSION = "scoring-1"
""" The version of the formulas of this module. `eval/judges.json` pins it with the judge. A change of a formula is a new version. """


def _met_count(criteria, met: dict[str, bool]) -> int:
    return sum(1 for criterion in criteria if met.get(criterion.id, False))


def _ratio(numerator: float, denominator: float) -> float:
    return numerator / denominator if denominator else 0.0


def weighted_compliance(criteria: list[Criterion] | tuple[Criterion, ...], met: dict[str, bool]) -> float:
    """ The weights of the criteria that are met over the positive weights. A negative weight lowers the score. """
    positive = sum(criterion.weight for criterion in criteria if criterion.weight > 0)
    reached = sum(criterion.weight for criterion in criteria if met.get(criterion.id, False))
    return _ratio(reached, positive)


def researchrubrics_scores(criteria, met: dict[str, bool]) -> dict[str, float]:
    return {
        "weighted_compliance": weighted_compliance(criteria, met),
        "pass_rate": _ratio(_met_count(criteria, met), len(criteria)),
    }


def draco_pass_rate(criteria, met: dict[str, bool]) -> float:
    """ The share of criteria that the report handles as the rubric wants. A penalty is handled when it is absent. """
    passed = sum(
        1
        for criterion in criteria
        if (criterion.weight > 0 and met.get(criterion.id, False)) or (criterion.weight < 0 and not met.get(criterion.id, False))
    )
    return _ratio(passed, len(criteria))


def draco_scores(criteria, met: dict[str, bool]) -> dict[str, float | dict[str, float]]:
    compliance = weighted_compliance(criteria, met)
    sections: dict[str, list[Criterion]] = {}
    for criterion in criteria:
        sections.setdefault(criterion.section, []).append(criterion)
    return {
        "normalized": min(1.0, max(0.0, compliance)),
        "pass_rate": draco_pass_rate(criteria, met),
        "sections": {name: min(1.0, max(0.0, weighted_compliance(members, met))) for name, members in sections.items()},
    }


def score_task(task: Task, met: dict[str, bool]) -> dict:
    """ The scores of one task. `met` maps the identifier of a criterion to the verdict of the judge. """
    criteria = task.criteria
    if task.benchmark == "researchrubrics":
        scores = researchrubrics_scores(criteria, met)
    elif task.benchmark == "draco":
        scores = draco_scores(criteria, met)
    else:
        raise ValueError(f"Unknown benchmark {task.benchmark!r}.")
    return {"id": task.id, "row": task.row, **scores, "criteria": len(criteria), "met": _met_count(criteria, met)}


def _mean(values) -> float:
    values = list(values)
    return sum(values) / len(values) if values else 0.0


def totals(benchmark: str, scores: list[dict]) -> dict[str, float | int | dict[str, float]]:
    """ The mean scores of a set of tasks. `score` is the normalized score of DRACO and the weighted compliance of ResearchRubrics. """
    main = "normalized" if benchmark == "draco" else "weighted_compliance"
    names = sorted({name for score in scores for name in score.get("sections", {})})
    return {
        "tasks": len(scores),
        "score": _mean(score[main] for score in scores),
        "pass_rate": _mean(score["pass_rate"] for score in scores),
        "sections": {name: _mean(score["sections"].get(name, 0.0) for score in scores) for name in names},
    }


def read_verdicts(path) -> dict[str, bool]:
    """
    The verdicts of one task in the layout of the stored upstream results: one JSON record per line, and each record
    has a `criterion_id` and `met`. The last record of a criterion wins.
    """
    met: dict[str, bool] = {}
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        record = json.loads(line)
        met[record["criterion_id"]] = bool(record["met"])
    return met


PARSE_FAILURE = "Failed to parse judge response"


def is_verdict(record: dict) -> bool:
    """
    True when a stored record of the upstream layout states a verdict. The upstream judge stores a response that it
    could not parse as a verdict `met=false`. The reasoning of that record starts with `PARSE_FAILURE`. The scorer of
    the stored verdicts counts the criterion as not met. A measurement of agreement leaves it out.
    """
    return not str(record.get("reasoning") or "").startswith(PARSE_FAILURE)


def score_verdict_files(benchmark: str, tasks: list[Task], verdicts_dir) -> dict:
    """
    Scores each task that has a file `<task id>.jsonl` in `verdicts_dir`. The result lists the tasks in the order of
    `tasks`, the mean scores, and the tasks without a verdict file.
    """
    scores = []
    without = []
    for task in tasks:
        path = Path(verdicts_dir) / f"{task.id}.jsonl"
        if not path.is_file():
            without.append(task.id)
            continue
        scores.append(score_task(task, read_verdicts(path)))
    return {"benchmark": benchmark, "tasks": scores, "totals": totals(benchmark, scores), "without_verdicts": without}
