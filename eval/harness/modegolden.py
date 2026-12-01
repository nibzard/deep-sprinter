import json
import re

CONFIDENCE = {"low": 0.33, "medium": 0.66, "high": 0.9}
CONFIDENCE_LINE = re.compile(
    r"^[ \t]*(?:\*\*)?confidence:(?:\*\*)?[ \t]*(low|medium|high)[ \t]*$",
    re.IGNORECASE | re.MULTILINE,
)


def score_report(report, expected_answers, expected_confidence):
    if not expected_answers or any(not answer.strip() for answer in expected_answers):
        raise ValueError("The answer key must contain nonempty answers.")
    if not report.strip():
        raise ValueError("The report is empty.")

    # Substring matching, the confidence fallback and Brier scoring follow inventory section 7.
    folded_report = report.casefold()
    matches = sum(answer.casefold() in folded_report for answer in expected_answers)
    expected = len(expected_answers)
    fully_correct = matches == expected
    confidence_line = CONFIDENCE_LINE.search(report)
    reported_confidence = confidence_line[1].casefold() if confidence_line else None
    used_confidence = reported_confidence or expected_confidence
    brier = (CONFIDENCE[used_confidence] - int(fully_correct)) ** 2
    return {
        "matches": matches,
        "expected": expected,
        "accuracy": matches / expected,
        "fully_correct": fully_correct,
        "expected_confidence": expected_confidence,
        "reported_confidence": reported_confidence,
        "used_confidence": used_confidence,
        "brier": round(brier, 4),
    }


def score_reports(reports, key_path):
    key = json.loads(key_path.read_text(encoding="utf-8"))
    if not key:
        raise ValueError("The answer key has no cases.")
    cases = {}
    for case_id, entry in sorted(key.items()):
        if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", case_id):
            raise ValueError(f"Invalid case ID {case_id!r}.")
        report = (reports / f"{case_id}.md").read_text(encoding="utf-8")
        cases[case_id] = score_report(
            report, entry["expected_answers"], entry["expected_confidence"]
        )

    matches = sum(case["matches"] for case in cases.values())
    expected = sum(case["expected"] for case in cases.values())
    return {
        "version": 1,
        "cases": cases,
        "totals": {
            "cases": len(cases),
            "matches": matches,
            "expected": expected,
            "accuracy": matches / expected,
            "fully_correct": sum(case["fully_correct"] for case in cases.values()),
            "mean_brier": round(sum(case["brier"] for case in cases.values()) / len(cases), 6),
        },
    }
