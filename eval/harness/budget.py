"""The budget of one benchmark batch. The research stage and the grading stage share it.

The service enforces the limit of one run. The runner enforces the limit of the batch (spec.md §13.3): it reserves
an estimate before it admits a task or a grading call, and it admits nothing when the available budget cannot cover
the estimate. A task waits while other work in flight holds a reservation, because that work can free budget. A
reservation ends when the charge is known. A charge that stays unknown stays charged at the value of
its reservation, so the available budget never states more than what is left (spec.md §12.2).

The amounts are integers in micro-USD, so each sum is exact.
"""

import json
import math
import os
from pathlib import Path
import threading

MICRO_USD = 1_000_000
RESEARCH = "research"
GRADING = "grading"


def to_micro(usd: float) -> int:
    """ An amount in USD as an integer count of micro-USD. """
    if isinstance(usd, bool) or not isinstance(usd, (int, float)) or not math.isfinite(usd) or usd < 0:
        raise ValueError(f"{usd!r} is not an amount of USD that is zero or more.")
    return int(round(usd * MICRO_USD))


def to_usd(micro_usd: int) -> float:
    return micro_usd / MICRO_USD


class Admission:
    """
    A reservation of the budget, from the admission of a task or of a grading call to its end. A method that ends the
    admission acts one time, so a later call after an error changes nothing. `spend` states what the admission charged.
    """

    def __init__(self, budget: "BatchBudget", stage: str, label: str, micro_usd: int):
        self.stage = stage
        """ `research` or `grading`. """
        self.label = label
        """ The task or the call that holds the reservation. """
        self.micro_usd = micro_usd
        self._budget = budget
        self._known_usd: float | None = None
        self._unknown_usd = 0.0
        self._ended = False

    @property
    def usd(self) -> float:
        return to_usd(self.micro_usd)

    @property
    def ended(self) -> bool:
        return self._ended

    def settle(self, known_usd: float | None = None, *, pending_usd: float = 0.0) -> None:
        """
        Ends the admission. `known_usd` is the charge that the service states, and `pending_usd` is the part of its
        reservations that is in flight. Without a known charge, the whole reservation stays charged as unknown.
        """
        if known_usd is None:
            self._budget._end(self, None, 0, self.micro_usd)
        else:
            self._budget._end(self, known_usd, to_micro(known_usd), to_micro(pending_usd))

    def release(self) -> None:
        """ Ends the admission of work that did not start. Nothing is charged. """
        self._budget._end(self, 0.0, 0, 0)

    def spend(self) -> dict:
        """ The charge of the admission. `known_usd` is `None` when the actual charge is not known. """
        return {"known_usd": self._known_usd, "unknown_usd": self._unknown_usd, "reservation_usd": self.usd}


class BatchBudget:
    """
    The budget of a batch, with three amounts.

    - `known_usd` is the charge that the providers state or estimate.
    - `unknown_usd` is charged at the value of a reservation whose actual charge is not known, or can still change.
    - `reserved_usd` belongs to the work in flight. It is not charged.

    The available budget is the limit without these three amounts. Threads can share one budget.
    """

    def __init__(self, limit_usd: float, *, known_usd: float = 0.0, unknown_usd: float = 0.0, reserved_usd: float = 0.0):
        self._limit = to_micro(limit_usd)
        if self._limit <= 0:
            raise ValueError("The budget of a batch must be above zero.")
        self._known = to_micro(known_usd)
        self._unknown = to_micro(unknown_usd)
        self._reserved = to_micro(reserved_usd)
        self._admissions: list[Admission] = []
        # A thread that waits for budget wakes when a reservation ends, or when the batch stops.
        self._condition = threading.Condition()

    def _amounts(self) -> tuple[int, int, int, int]:
        """ The limit and the three amounts of one moment. """
        with self._condition:
            return self._limit, self._known, self._unknown, self._reserved

    @property
    def limit_usd(self) -> float:
        return to_usd(self._limit)

    @property
    def known_usd(self) -> float:
        return to_usd(self._amounts()[1])

    @property
    def unknown_usd(self) -> float:
        return to_usd(self._amounts()[2])

    @property
    def reserved_usd(self) -> float:
        return to_usd(self._amounts()[3])

    @property
    def spent_usd(self) -> float:
        """ The known charges and the charges that stay unknown. """
        _, known, unknown, _ = self._amounts()
        return to_usd(known + unknown)

    @property
    def available_usd(self) -> float:
        limit, known, unknown, reserved = self._amounts()
        return to_usd(limit - known - unknown - reserved)

    def admit(self, amount_usd: float, stage: str, label: str) -> Admission | None:
        """
        Reserves `amount_usd` for a task or a call of `stage`, and returns its admission. The result is `None` when
        the available budget cannot cover the amount: the caller then admits nothing.
        """
        amount = to_micro(amount_usd)
        if amount <= 0:
            raise ValueError("A reservation must be above zero.")
        with self._condition:
            if amount > self._limit - self._known - self._unknown - self._reserved:
                return None
            admission = Admission(self, stage, label, amount)
            self._reserved += amount
            self._admissions.append(admission)
        return admission

    def wait_for_room(self, amount_usd: float, stopped) -> bool:
        """
        Waits until the available budget can cover `amount_usd`, or until no reservation is in flight. `stopped` is a
        function that is true when the batch ended. The result is `True` only in the first case. A thread that shares
        the budget admits with `admit` after this wait, and waits again when another thread took the room.
        """
        amount = to_micro(amount_usd)
        with self._condition:
            while True:
                if stopped():
                    return False
                if amount <= self._limit - self._known - self._unknown - self._reserved:
                    return True
                if self._reserved == 0:
                    return False
                self._condition.wait()

    def wake(self) -> None:
        """ Wakes each thread that waits for budget. A batch calls this when it ends. """
        with self._condition:
            self._condition.notify_all()

    def _end(self, admission: Admission, known_usd: float | None, known: int, unknown: int) -> None:
        """
        Ends one admission and charges `known` and `unknown`. An admission ends one time: a call that comes after its
        end changes nothing, so the budget counts each reservation one time, also when the batch abandoned it.
        """
        with self._condition:
            if admission._ended:
                return
            self._reserved -= admission.micro_usd
            self._known += known
            self._unknown += unknown
            self._admissions.remove(admission)
            admission._known_usd, admission._unknown_usd, admission._ended = known_usd, to_usd(unknown), True
            self._condition.notify_all()

    def abandon_reserved(self) -> None:
        """
        Charges each reservation in flight as unknown. A batch calls this when it ends before their work states a
        result. Each admission in flight ends here, so a task that ends later does not charge its reservation again.
        """
        with self._condition:
            for admission in list(self._admissions):
                admission.settle()
            # A reservation of the constructor has no admission.
            self._unknown += self._reserved
            self._reserved = 0
            self._condition.notify_all()

    def as_json(self) -> dict:
        """ The budget of one moment, as data that a later stage reads. """
        limit, known, unknown, reserved = self._amounts()
        return {
            "version": 1,
            "limit_usd": to_usd(limit),
            "known_usd": to_usd(known),
            "unknown_usd": to_usd(unknown),
            "reserved_usd": to_usd(reserved),
            "spent_usd": to_usd(known + unknown),
            "available_usd": to_usd(limit - known - unknown - reserved),
        }

    def save(self, path) -> None:
        """ Writes the budget after each task, so that a later stage reads what the earlier stage spent. """
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(path.name + ".tmp")
        temporary.write_text(json.dumps(self.as_json(), indent=2) + "\n", encoding="utf-8")
        os.replace(temporary, path)

    @classmethod
    def load(cls, path) -> "BatchBudget":
        """
        The budget that `save` wrote. The reservations that were in flight when the earlier part ended count as
        charges that stay unknown. A file of another version is an error.
        """
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("version") != 1:
            raise ValueError(f"{path} is not a budget of version 1.")
        return cls(data["limit_usd"], known_usd=data["known_usd"], unknown_usd=data["unknown_usd"] + data["reserved_usd"], reserved_usd=0.0)
