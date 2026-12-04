import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest import mock

from eval.harness import budget as budget_module
from eval.harness.budget import GRADING, RESEARCH, BatchBudget, to_micro, to_usd

WAIT_SECONDS = 10


def waiting(budget: BatchBudget, amount: float, stopped=lambda: False):
    """ A thread that waits for budget. `results` gets the answer of the wait. It stays empty when the wait does not end. """
    results: list = []
    thread = threading.Thread(target=lambda: results.append(budget.wait_for_room(amount, stopped)), daemon=True)
    thread.start()
    return thread, results


def answer_of(thread: threading.Thread, results: list) -> list:
    """ The answer of a thread that waits for budget, after the thread ended or after its limit of time. """
    thread.join(WAIT_SECONDS)
    return results


class AmountTests(unittest.TestCase):
    def test_an_amount_of_usd_is_an_integer_count_of_micro_usd(self):
        self.assertEqual((to_micro(0.35), to_micro(0), to_micro(1.5), to_usd(350_000)), (350_000, 0, 1_500_000, 0.35))

    def test_an_amount_that_is_not_zero_or_more_is_an_error(self):
        for value in (-1, float("nan"), float("inf"), True, "0.35", None):
            with self.assertRaises(ValueError, msg=repr(value)):
                to_micro(value)

    def test_a_budget_of_zero_or_less_is_an_error(self):
        for limit in (0, -1):
            with self.assertRaises(ValueError):
                BatchBudget(limit)
        # The smallest budget is one micro-USD.
        self.assertEqual((BatchBudget(0.000001).limit_usd, BatchBudget(0.000001).available_usd), (0.000001, 0.000001))


class BudgetTests(unittest.TestCase):
    def test_a_reservation_leaves_the_available_budget_and_ends_at_its_charge(self):
        budget = BatchBudget(1.0)
        admission = budget.admit(0.35, RESEARCH, "draco:d-0")
        self.assertEqual((admission.stage, admission.label, admission.usd), (RESEARCH, "draco:d-0", 0.35))
        self.assertEqual((budget.reserved_usd, budget.available_usd, budget.spent_usd), (0.35, 0.65, 0.0))
        admission.settle(0.0125, pending_usd=0.0005)
        self.assertEqual((budget.known_usd, budget.unknown_usd, budget.reserved_usd, budget.available_usd), (0.0125, 0.0005, 0.0, 0.987))
        self.assertEqual(admission.spend(), {"known_usd": 0.0125, "unknown_usd": 0.0005, "reservation_usd": 0.35})

    def test_a_charge_that_stays_unknown_stays_charged_at_its_reservation(self):
        budget = BatchBudget(1.0)
        budget.admit(0.35, RESEARCH, "draco:d-0").settle()
        self.assertEqual((budget.known_usd, budget.unknown_usd, budget.available_usd), (0.0, 0.35, 0.65))

    def test_nothing_is_admitted_when_the_available_budget_cannot_cover_the_estimate(self):
        budget = BatchBudget(0.5)
        first = budget.admit(0.35, RESEARCH, "draco:d-0")
        self.assertEqual(budget.available_usd, 0.15)
        self.assertIsNone(budget.admit(0.35, RESEARCH, "draco:d-1"))
        self.assertEqual(budget.reserved_usd, 0.35)
        first.settle(0.1)
        self.assertIsNotNone(budget.admit(0.35, RESEARCH, "draco:d-1"))

    def test_a_reservation_must_be_above_zero(self):
        with self.assertRaises(ValueError):
            BatchBudget(1.0).admit(0, RESEARCH, "draco:d-0")
        # The smallest reservation is one micro-USD.
        self.assertEqual(BatchBudget(1.0).admit(0.000001, RESEARCH, "draco:d-0").usd, 0.000001)

    def test_work_that_did_not_start_is_released_and_charges_nothing(self):
        budget = BatchBudget(1.0)
        budget.admit(0.35, RESEARCH, "draco:d-0").release()
        self.assertEqual((budget.reserved_usd, budget.spent_usd, budget.available_usd), (0.0, 0.0, 1.0))

    def test_the_methods_that_end_an_admission_act_one_time(self):
        budget = BatchBudget(1.0)
        admission = budget.admit(0.35, RESEARCH, "draco:d-0")
        admission.settle(0.1)
        admission.settle(0.2)
        admission.release()
        self.assertEqual((admission.ended, budget.known_usd, budget.reserved_usd), (True, 0.1, 0.0))
        released = budget.admit(0.35, RESEARCH, "draco:d-1")
        released.release()
        released.settle(0.2)
        self.assertEqual((budget.known_usd, budget.reserved_usd), (0.1, 0.0))

    def test_a_charge_above_the_reservation_is_charged_in_full(self):
        budget = BatchBudget(1.0)
        budget.admit(0.01, GRADING, "draco:d-0:c-0").settle(1.5)
        self.assertEqual((budget.known_usd, budget.available_usd), (1.5, -0.5))
        self.assertIsNone(budget.admit(0.01, GRADING, "draco:d-0:c-1"))

    def test_threads_share_one_budget_and_admit_no_more_than_its_limit(self):
        budget = BatchBudget(1.0)
        admitted = []

        def admit(index):
            admission = budget.admit(0.1, RESEARCH, f"draco:d-{index}")
            if admission is not None:
                admitted.append(admission)

        threads = [threading.Thread(target=admit, args=(index,)) for index in range(16)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        self.assertEqual(len(admitted), 10)
        self.assertEqual(budget.reserved_usd, 1.0)
        self.assertEqual(budget.available_usd, 0.0)

    def test_the_reservations_in_flight_are_charged_as_unknown_when_a_batch_abandons_them(self):
        budget = BatchBudget(1.0)
        budget.admit(0.3, RESEARCH, "draco:d-0")
        budget.admit(0.2, RESEARCH, "draco:d-1")
        budget.abandon_reserved()
        self.assertEqual((budget.reserved_usd, budget.unknown_usd, budget.available_usd), (0.0, 0.5, 0.5))

    def test_a_reservation_that_the_batch_abandoned_does_not_charge_again_when_its_work_ends_later(self):
        budget = BatchBudget(1.0)
        first = budget.admit(0.35, RESEARCH, "draco:d-0")
        second = budget.admit(0.25, RESEARCH, "draco:d-1")
        budget.abandon_reserved()
        # The work of each reservation ends later. One states its charge, and the other did not start. The reservations
        # ended, so the budget counts nothing again.
        first.settle(0.003, pending_usd=0.002)
        second.release()
        self.assertEqual((first.ended, first.spend()), (True, {"known_usd": None, "unknown_usd": 0.35, "reservation_usd": 0.35}))
        self.assertEqual((second.ended, second.spend()), (True, {"known_usd": None, "unknown_usd": 0.25, "reservation_usd": 0.25}))
        self.assertEqual((budget.reserved_usd, budget.known_usd, budget.unknown_usd, budget.available_usd), (0.0, 0.0, 0.6, 0.4))
        # A batch that abandons its reservations again changes nothing.
        budget.abandon_reserved()
        self.assertEqual((budget.reserved_usd, budget.known_usd, budget.unknown_usd), (0.0, 0.0, 0.6))

    def test_a_batch_that_abandons_a_reservation_while_its_work_states_its_charge_charges_it_one_time(self):
        budget = BatchBudget(1.0)
        admission = budget.admit(0.35, RESEARCH, "draco:d-0")
        real = budget_module.to_micro
        strikes = []

        def struck(usd):
            # The batch abandons its reservations after the work began to state its charge, and before that charge
            # comes to the budget.
            if not strikes:
                strikes.append(usd)
                budget.abandon_reserved()
            return real(usd)

        with mock.patch.object(budget_module, "to_micro", struck):
            admission.settle(0.003, pending_usd=0.002)
        self.assertEqual(len(strikes), 1)
        self.assertEqual((admission.ended, admission.spend()["unknown_usd"]), (True, 0.35))
        self.assertEqual((budget.reserved_usd, budget.known_usd, budget.unknown_usd), (0.0, 0.0, 0.35))

    def test_a_reservation_of_the_constructor_is_charged_as_unknown_when_a_batch_abandons_it(self):
        # A reservation that the constructor got has no admission.
        budget = BatchBudget(1.0, reserved_usd=0.5)
        budget.abandon_reserved()
        self.assertEqual((budget.reserved_usd, budget.unknown_usd, budget.available_usd), (0.0, 0.5, 0.5))

    def test_the_budget_of_a_file_keeps_its_amounts_and_charges_the_reservations_in_flight_as_unknown(self):
        with tempfile.TemporaryDirectory() as directory:
            # `save` makes each directory of its path.
            path = Path(directory) / "part-2" / "part-3" / "budget.json"
            budget = BatchBudget(6.0, known_usd=0.4, unknown_usd=0.35, reserved_usd=0.7)
            budget.save(path)
            stored = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(stored["version"], 1)
            self.assertEqual((stored["spent_usd"], stored["available_usd"]), (0.75, 4.55))
            loaded = BatchBudget.load(path)
            self.assertEqual(loaded.as_json(), {**stored, "unknown_usd": 1.05, "reserved_usd": 0.0, "spent_usd": 1.45, "available_usd": 4.55})

    def test_a_file_of_another_version_is_an_error(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "budget.json"
            path.write_text(json.dumps({"version": 2}), encoding="utf-8")
            with self.assertRaises(ValueError):
                BatchBudget.load(path)

    def test_a_thread_that_waits_for_budget_passes_when_a_reservation_in_flight_ends(self):
        budget = BatchBudget(1.0)
        held = budget.admit(0.6, RESEARCH, "draco:d-0")
        waiter, passed = waiting(budget, 0.6)
        # The first reservation stands, so the waiter cannot pass.
        time.sleep(0.05)
        self.assertEqual(passed, [])
        # The end of the reservation runs in a thread too. So the test states a lock of the budget that does not open.
        ending = threading.Thread(target=held.settle, args=(0.1,), daemon=True)
        ending.start()
        self.assertEqual(answer_of(waiter, passed), [True])
        ending.join(WAIT_SECONDS)
        self.assertFalse(ending.is_alive())
        self.assertEqual((budget.reserved_usd, budget.known_usd, budget.available_usd), (0.0, 0.1, 0.9))
        # An amount that is equal to the available budget has room. An amount above the limit has no room. No
        # reservation is in flight, so each wait ends at once.
        self.assertEqual(answer_of(*waiting(budget, 0.9)), [True])
        self.assertEqual(answer_of(*waiting(budget, 1.5)), [False])

    def test_a_wait_for_budget_ends_when_the_batch_stops(self):
        budget = BatchBudget(1.0)
        budget.admit(0.9, RESEARCH, "draco:d-0")
        stopped = threading.Event()
        waiter, passed = waiting(budget, 0.5, stopped.is_set)
        time.sleep(0.05)
        self.assertEqual(passed, [])
        stopped.set()
        budget.wake()
        self.assertEqual(answer_of(waiter, passed), [False])

    def test_a_waiter_ends_when_a_batch_abandons_its_reservations(self):
        budget = BatchBudget(1.0)
        budget.admit(0.6, RESEARCH, "draco:d-0")
        waiter, passed = waiting(budget, 0.6)
        time.sleep(0.05)
        self.assertEqual(passed, [])
        # The reservation became a charge that stays unknown. No room came free, and nothing is in flight.
        budget.abandon_reserved()
        self.assertEqual(answer_of(waiter, passed), [False])
        self.assertEqual((budget.reserved_usd, budget.unknown_usd, budget.available_usd), (0.0, 0.6, 0.4))
