"""A stand-in for a judge in the tests of the benchmark runner. It makes no model call.

A verdict is `met` when the report holds the text of the criterion. `refuse` names the criteria or the tasks for which
the call of the judge fails.
"""

import threading

from eval.harness.grading import Judge, Verdict


class JudgeStub(Judge):
    name = "stub"

    def __init__(self, price: float = 0.01, *, known: bool = True, refuse=()):
        self.price = price
        self.known = known
        self.refuse = frozenset(refuse)
        self.calls: list[tuple[str, str]] = []
        self._lock = threading.Lock()

    def describe(self) -> dict:
        return {"model": "stub-model", "price_usd": self.price}

    def configuration(self) -> dict:
        # The price of a call changes no verdict, so it is not a part of the configuration.
        return {"model": "stub-model"}

    def estimate_usd(self, task, criterion) -> float:
        return self.price

    def judge(self, task, criterion, report: str) -> Verdict:
        with self._lock:
            self.calls.append((task.id, criterion.id))
        if criterion.id in self.refuse or task.id in self.refuse:
            raise RuntimeError("The provider refused the call of the judge.")
        return Verdict("stub wrote" in report or "gate closed" in report, self.price if self.known else None, model="stub-model", confidence=0.9, reasoning="The stand-in read the report.", tokens_used=120)
