"""The batch of the legacy baseline (acceptance 7 of T031). The stand-in process stands for the legacy harness."""

import contextlib
import dataclasses
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

from eval.harness import __main__ as cli, batch, grading, legacy
from eval.tests.bench_fixtures import UPSTREAM_COMMIT, BatchWatchdog, Reservations, dataset_of, files_agree, interrupts, pool_threads, stop_wakes
from eval.tests.test_legacy import COMMAND, alive, task

RETRIEVAL = "Parallel search with Exa as the complementary retrieval, in the test."
REPORT = "# Report\n\nThe gate closed.\n"
CHILD_SECONDS = 0.8
""" The time until a child of the stand-in ends after the batch stopped, in a test of more than one interrupt. """
CHARGED = {"known_usd": None, "unknown_usd": 0.5, "reservation_usd": 0.5}


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def gone(pids, seconds=10.0) -> bool:
    """
    True when each process of `pids` is dead or a zombie. The adapter kills the group of the child and waits for the
    child. A process of that group that the child started becomes a zombie a moment later.
    """
    deadline = time.monotonic() + seconds
    while any(alive(pid) for pid in pids) and time.monotonic() < deadline:
        time.sleep(0.02)
    return not any(alive(pid) for pid in pids)


def stopped_before_the_summary(output, report) -> bool:
    """ True when the child of `report` wrote its last heartbeat before the summary of the batch came into being. """
    beats = [float(line) for line in report.with_suffix(".heartbeat").read_text(encoding="utf-8").splitlines() if line.strip()]
    return bool(beats) and beats[-1] < (output / batch.SUMMARY_FILE).stat().st_mtime


def collected(pids, seconds=5.0) -> bool:
    """
    True when the system has no process with an identifier of `pids`. A child that the adapter did not collect stays
    as a zombie. The parent of a process that the child started collects it a moment later.
    """
    deadline = time.monotonic() + seconds
    while any(Path(f"/proc/{pid}").exists() for pid in pids) and time.monotonic() < deadline:
        time.sleep(0.02)
    return not any(Path(f"/proc/{pid}").exists() for pid in pids)


class LegacyBatchCase(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="t031-legacy-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        BatchWatchdog().install(self)
        self.log = self.root / "stub.log"
        environment = mock.patch.dict(os.environ, {"STUB_LOG": str(self.log)})
        environment.start()
        self.addCleanup(environment.stop)
        self.manifest, self.cache = None, None

    def dataset(self, prompts, **members):
        self.manifest, self.cache = dataset_of(self.root / "data", prompts, (), **members)

    def output(self) -> Path:
        return self.root / "out"

    def options(self, **members) -> legacy.LegacyOptions:
        base = {
            "output": self.output(),
            "retrieval": RETRIEVAL,
            "task_reserve_usd": 0.5,
            "command": COMMAND,
            "manifest": self.manifest,
            "cache": self.cache,
            "build": "test-build",
        }
        base.update(members)
        return legacy.LegacyOptions(**base)

    def run_batch(self, **members):
        """ One legacy batch with the printed summary out of the way. The result is the summary, the results and the output. """
        judge = members.pop("judge", None)
        options = self.options(**members)
        with contextlib.redirect_stdout(io.StringIO()):
            summary = legacy.legacy_batch(options, judge=judge)
        return summary, read(options.output / batch.TASKS_FILE), options.output

    def lines(self):
        """ One record for each run of the stand-in. """
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]


class LegacyBatchTests(LegacyBatchCase):
    def test_each_task_runs_in_the_adapter_and_charges_its_reservation(self):
        self.dataset(["completed", "failed", "noreport"])
        with mock.patch.object(legacy, "run_legacy", wraps=legacy.run_legacy) as adapter:
            summary, results, output = self.run_batch()
        # The batch runs each task through `run_legacy`, the adapter of T030.
        self.assertEqual(adapter.call_count, 3)
        self.assertEqual(
            [(result["status"], result["reason"], result["exit_code"]) for result in results],
            [("completed", None, 0), ("failed", "exit_1", 1), ("failed", "no_report", 0)],
        )
        self.assertEqual((results[0]["detail"], results[0]["report"]), (None, "reports/draco/d-0.md"))
        self.assertEqual((output / results[0]["report"]).read_text(encoding="utf-8"), REPORT)
        self.assertEqual(results[1]["detail"], "Task failed: the provider refused the request.")
        self.assertEqual(results[2]["detail"], "The legacy harness exited with status 0 and wrote no report.")
        # The legacy harness states no cost, so each task charges its reservation as a charge that is not known.
        self.assertEqual([result["spend"] for result in results], [CHARGED] * 3)
        spend = summary["research"]["spend"]
        self.assertEqual((spend["known_usd"], spend["unknown_usd"], spend["tasks_without_a_known_spend"], spend["total_usd"]), (0.0, 1.5, 3, 1.5))
        self.assertEqual((summary["research"]["completed"], summary["research"]["failed"], summary["research"]["reports"]), (1, 2, 1))
        self.assertEqual((summary["budget"]["unknown_usd"], summary["budget"]["available_usd"], summary["budget"]["reserved_usd"]), (1.5, 4.5, 0.0))
        self.assertLess(summary["research"]["latency_seconds"]["max"], 30)
        self.assertEqual([(entry["task"], entry["stage"], entry["status"], entry["reason"]) for entry in summary["unfinished"]], [("draco:d-1", "research", "failed", "exit_1"), ("draco:d-2", "research", "failed", "no_report")])
        self.assertFalse(summary["ok"])

    def test_the_error_of_a_failed_child_is_cut_at_500_characters(self):
        self.dataset(["long-error"])
        _, results, _ = self.run_batch()
        # The adapter keeps the first 500 characters of the error of the child.
        self.assertEqual([(result["status"], result["reason"], result["exit_code"], result["detail"]) for result in results], [("failed", "exit_2", 2, "E" * 500)])

    def test_a_report_with_no_content_is_no_report_and_a_later_part_runs_the_task_again(self):
        self.dataset(["empty-report"])
        summary, results, output = self.run_batch()
        no_report = "The legacy harness exited with status 0 and wrote no report."
        self.assertEqual([(result["status"], result["reason"], result["report"], result["detail"]) for result in results], [("failed", "no_report", None, no_report)])
        report = output / "reports" / "draco" / "d-0.md"
        self.assertEqual(report.read_bytes(), b"")
        self.assertEqual(summary["unfinished"], [{"task": "draco:d-0", "stage": "research", "status": "failed", "reason": "no_report", "detail": no_report}])
        # The report has no content, so the resume rule does not skip the task.
        self.assertFalse(legacy.resume_rule(report, report.with_suffix(".usage.json")))
        _, results, _ = self.run_batch(resume=True)
        self.assertEqual([result["resumed"] for result in results], [False])
        self.assertEqual(len(self.lines()), 2)

    def test_the_adapter_looks_at_the_stop_of_the_batch_after_each_half_second(self):
        self.assertEqual(legacy.STOP_SLICE_SECONDS, 0.5)
        readme = " ".join((batch.EVAL / "README.md").read_text(encoding="utf-8").split())
        self.assertIn("The adapter looks at the stop of the batch after each half second.", readme)

    def test_the_cache_key_of_each_task_has_the_prefix_of_the_batch_and_no_two_batches_share_it(self):
        self.dataset(["completed", "completed"])
        first, results, output = self.run_batch(cache_condition="warm")
        batch_id = read(output / batch.RUN_FILE)["batch_id"]
        # Upstream used `{benchmark}:{task_id}` as its key, so its cache stayed warm across runs. Here the batch is a
        # part of the key.
        self.assertEqual(sorted(line["cache"] for line in self.lines()), [f"{batch_id}:draco:d-0", f"{batch_id}:draco:d-1"])
        self.assertEqual([result["cache_key"] for result in results], [f"{batch_id}:draco:d-{row}" for row in range(2)])
        self.assertEqual({result["cache_condition"] for result in results}, {"warm"})
        sidecar = read(output / "reports" / "draco" / "d-0.usage.json")
        self.assertEqual((sidecar["cache"], sidecar["max"], sidecar["directory"]), (f"{batch_id}:draco:d-0", "900", str(output)))
        self.assertEqual(sidecar["arguments"]["--topic"], "completed")
        run = read(output / batch.RUN_FILE)
        self.assertEqual(run["retrieval"], {"conditions": RETRIEVAL, "cache": "warm", "cache_key_prefix": batch_id, "concurrency": 6})
        # A named prefix is a part of the record, and each key of the batch starts with it.
        second, results, other = self.run_batch(output=self.root / "second", cache_prefix="bench-7", cache_condition="cold")
        self.assertNotEqual(read(other / batch.RUN_FILE)["batch_id"], batch_id)
        self.assertEqual([result["cache_key"] for result in results], ["bench-7:draco:d-0", "bench-7:draco:d-1"])
        self.assertEqual(read(other / batch.RUN_FILE)["retrieval"]["cache_key_prefix"], "bench-7")

    def test_the_run_record_states_the_baseline_the_build_and_the_conditions_of_the_batch(self):
        self.dataset(["completed"])
        # One source is the lowest number that the option accepts.
        _, results, output = self.run_batch(conditions=(("search", "parallel,exa"), ("note", "candidate 7")), depth="deep", max_sources=1, timeout_seconds=120)
        run = read(output / batch.RUN_FILE)
        self.assertEqual(
            run["legacy_baseline"],
            {
                "name": "upstream-single-agent",
                "harness": "single agent loop",
                "entry": "src/bench.ts",
                "uses_v1": False,
                "manifest_commit": UPSTREAM_COMMIT,
                "checkout": None,
                "commit": None,
                "matches_manifest_commit": None,
                "command": COMMAND,
                "stand_in": True,
            },
        )
        self.assertEqual(run["system"], {"name": "upstream-single-agent", "path": "subprocess", "depth": "deep", "max_sources": 1})
        self.assertEqual(run["build"], {"source": "option", "commit": "test-build", "dirty": None, "changes": None, "changes_sha256": None})
        self.assertEqual(run["conditions"], {"search": "parallel,exa", "note": "candidate 7"})
        self.assertEqual((run["task_reserve_usd"], run["timeout_seconds"], run["budget_usd"], run["kind"], run["resumed_at"]), (0.5, 120, 6.0, "legacy", []))
        self.assertEqual([(member["benchmark"], member["id"], member["row"]) for member in run["tasks"]], [("draco", "d-0", 0)])
        received = read(output / "reports" / "draco" / "d-0.usage.json")
        # The child got the options of the record, and only the prompt of the task.
        self.assertEqual(received["arguments"]["--depth"], "deep")
        self.assertEqual(received["arguments"]["--max-sources"], "1")
        self.assertEqual(received["max"], "120")

    def test_the_batch_refuses_a_task_when_the_budget_that_is_left_cannot_cover_its_reservation(self):
        self.dataset(["completed", "completed", "completed"])
        summary, results, output = self.run_batch(budget_usd=0.6)
        # The three tasks start together. The first one that reserves runs. The two others wait until it ends, and
        # 0.10 USD is then left.
        completed = [result for result in results if result["status"] == "completed"]
        refused = [result for result in results if result["status"] == "not_admitted"]
        self.assertEqual((len(completed), len(refused)), (1, 2))
        self.assertEqual([result["reason"] for result in refused], ["budget"] * 2)
        self.assertIn("available budget (0.100000 USD) is below the 0.500000 USD that one task reserves, and no task is in flight.", refused[0]["detail"])
        self.assertEqual([result["spend"] for result in refused], [None, None])
        self.assertEqual(len(self.lines()), 1)
        self.assertEqual((summary["budget"]["unknown_usd"], summary["budget"]["available_usd"]), (0.5, 0.1))
        self.assertEqual(sorted((entry["task"], entry["status"], entry["reason"]) for entry in summary["unfinished"]), sorted((f"draco:{result['id']}", "not_admitted", "budget") for result in refused))

    def test_no_room_is_left_when_each_task_charges_its_whole_reservation(self):
        # Two tasks hold the two reservations that the budget covers. The legacy harness states no cost, so each task
        # charges its whole reservation. The third task then has no room, and the batch refuses it.
        self.dataset(["completed"] * 3)
        summary, results, _ = self.run_batch(budget_usd=1.0, concurrency=2)
        self.assertEqual([result["status"] for result in results], ["completed", "completed", "not_admitted"])
        self.assertEqual(results[2]["reason"], "budget")
        self.assertEqual(len(self.lines()), 2)
        self.assertEqual((summary["budget"]["unknown_usd"], summary["budget"]["available_usd"]), (1.0, 0.0))

    @unittest.skipUnless(Path("/proc/self").exists(), "This test reads the state of a process from the proc file system.")
    def test_a_timed_out_child_is_stopped_before_the_batch_reports_spend_and_unfinished_work(self):
        self.dataset(["hang"])
        summary, results, output = self.run_batch(timeout_seconds=2)
        started = time.time()
        result = results[0]
        self.assertEqual((result["status"], result["reason"], result["detail"], result["report"]), ("timed_out", "timeout", "Timed out after 2 seconds.", None))
        self.assertEqual(result["spend"], CHARGED)
        report = output / "reports" / "draco" / "d-0.md"
        pids = json.loads(report.with_suffix(".pids").read_text(encoding="utf-8"))
        # The child stopped before the summary of the batch came into being: its last heartbeat is before that file.
        self.assertTrue(stopped_before_the_summary(output, report))
        self.assertTrue(gone(pids))
        self.assertLess((output / batch.SUMMARY_FILE).stat().st_mtime, started + 60)
        self.assertFalse((output / "reports" / "draco" / "d-0.usage.json").exists())
        # The two files of the resume rule are not there, so a later part runs the task again.
        self.assertFalse(legacy.resume_rule(report, report.with_suffix(".usage.json")))
        self.assertEqual(summary["unfinished"], [{"task": "draco:d-0", "stage": "research", "status": "timed_out", "reason": "timeout", "detail": "Timed out after 2 seconds."}])
        self.assertIn("draco:d-0: research timed_out (timeout). Timed out after 2 seconds.", "\n".join(batch.summary_lines(summary)))

    def test_a_later_part_skips_only_a_task_with_a_report_and_a_usage_file_and_keeps_the_keys_of_the_first_part(self):
        self.dataset(["completed", "failed", "noreport"])
        first, results, output = self.run_batch()
        batch_id = read(output / batch.RUN_FILE)["batch_id"]
        self.assertEqual(len(self.lines()), 3)
        # An interrupt ended the earlier part while a task was in flight: its reservation counts as a charge that is
        # not known.
        stored = read(output / batch.BUDGET_FILE)
        stored.update(unknown_usd=1.0, reserved_usd=0.5)
        (output / batch.BUDGET_FILE).write_text(json.dumps(stored), encoding="utf-8")
        second, results, output = self.run_batch(resume=True)
        self.assertEqual(read(output / batch.RUN_FILE)["batch_id"], batch_id)
        self.assertEqual(len(read(output / batch.RUN_FILE)["resumed_at"]), 1)
        self.assertEqual([result["resumed"] for result in results], [True, False, False])
        self.assertEqual([result["status"] for result in results], ["completed", "failed", "failed"])
        # Only the two tasks without a complete result ran again, with the keys of the first part.
        self.assertEqual(sorted(line["cache"] for line in self.lines()[3:]), [f"{batch_id}:draco:d-1", f"{batch_id}:draco:d-2"])
        self.assertEqual(second["tasks"]["resumed"], 1)
        # 1.0 USD of the first part, 0.5 USD of the task in flight, and 1.0 USD of the two tasks of the second part.
        self.assertEqual((second["budget"]["unknown_usd"], second["budget"]["reserved_usd"], second["budget"]["available_usd"]), (2.5, 0.0, 3.5))
        # Without the usage file, the resume rule does not skip the task.
        (output / "reports" / "draco" / "d-0.usage.json").unlink()
        third, results, _ = self.run_batch(resume=True)
        self.assertEqual([result["resumed"] for result in results], [False, False, False])
        self.assertEqual(len(self.lines()), 8)
        self.assertEqual(len(read(output / batch.RUN_FILE)["resumed_at"]), 2)
        self.assertEqual(third["tasks"]["resumed"], 0)

    def test_a_part_that_resumes_needs_the_record_of_an_earlier_part(self):
        self.dataset(["completed"])
        with self.assertRaises(ValueError) as caught:
            self.run_batch(resume=True)
        self.assertIn("holds no run.json", str(caught.exception))

    def test_a_command_that_does_not_start_fails_its_task_and_stops_the_batch(self):
        self.dataset(["completed", "completed"])
        summary, results, _ = self.run_batch(command=[str(self.root / "no-such-program")], concurrency=1)
        self.assertEqual([(result["status"], result["reason"], result["spend"]) for result in results], [("failed", "not_started", {"known_usd": 0.0, "unknown_usd": 0.0, "reservation_usd": 0.5}), ("not_admitted", "command", None)])
        self.assertIn("FileNotFoundError", results[0]["detail"])
        self.assertEqual((summary["budget"]["spent_usd"], len(self.lines())), (0.0, 0))

    def test_a_prompt_that_the_command_line_cannot_hold_fails_its_task_and_stops_the_batch(self):
        self.dataset(["What is the toll?\x00", "completed"])
        summary, results, _ = self.run_batch(concurrency=1)
        self.assertEqual([(result["status"], result["reason"], result["spend"]) for result in results], [("failed", "not_started", {"known_usd": 0.0, "unknown_usd": 0.0, "reservation_usd": 0.5}), ("not_admitted", "command", None)])
        self.assertIn("ValueError: embedded null byte", results[0]["detail"])
        self.assertEqual((summary["budget"]["spent_usd"], len(self.lines())), (0.0, 0))

    @unittest.skipUnless(Path("/proc/self").exists(), "This test reads the state of a process from the proc file system.")
    def test_an_interrupt_stops_the_children_in_flight_before_the_summary_exists(self):
        self.dataset(["hang", "hang", "completed"])
        output = self.output()

        def interrupt(signum, frame):
            raise KeyboardInterrupt

        def interrupt_later():
            # The interrupt comes when the two children are in flight.
            paths = [output / "reports" / "draco" / f"d-{row}.pids" for row in range(2)]
            deadline = time.monotonic() + 60
            while not all(path.is_file() for path in paths) and time.monotonic() < deadline and not disarmed.is_set():
                time.sleep(0.02)
            if disarmed.wait(0.5):
                return
            os.kill(os.getpid(), signal.SIGALRM)

        disarmed = threading.Event()
        previous = signal.signal(signal.SIGALRM, interrupt)
        armed = threading.Thread(target=interrupt_later, daemon=True)
        armed.start()
        try:
            summary, results, output = self.run_batch(output=output, concurrency=2)
        finally:
            disarmed.set()
            armed.join(60)
            signal.signal(signal.SIGALRM, previous)
        self.assertEqual([(result["status"], result["reason"], result["detail"]) for result in results], [("cancelled", "interrupted", "The adapter stopped the child at an interrupt.")] * 2 + [("not_admitted", "interrupted", "The runner stopped the batch at an interrupt.")])
        self.assertTrue(all(result["spend"] == CHARGED for result in results[:2]))
        for row in range(2):
            report = output / "reports" / "draco" / f"d-{row}.md"
            pids = json.loads(report.with_suffix(".pids").read_text(encoding="utf-8"))
            # Each child stopped before the summary of the batch came into being.
            self.assertTrue(stopped_before_the_summary(output, report), row)
            self.assertTrue(gone(pids), row)
        self.assertEqual((summary["budget"]["unknown_usd"], summary["budget"]["reserved_usd"], summary["ok"]), (1.0, 0.0, False))

    def test_a_second_interrupt_does_not_end_the_wait_for_the_children_in_flight(self):
        # The interrupts come 0.3 seconds apart, as strokes of Ctrl-C. Each child in flight ends CHILD_SECONDS after
        # the batch stops, so the two children are in flight at the second interrupt.
        self.dataset(["hang", "hang", "completed"])
        stated, inside = [], []
        lock = threading.Lock()
        with Reservations() as reservations:
            for count in (1, 2):
                held = threading.Event()
                handlers = []

                def held_adapter(command, task, report, usage, **keywords):
                    # The child ends only when the batch stopped CHILD_SECONDS before.
                    with lock:
                        inside.append(task.id)
                    held.wait(30)
                    return legacy.LegacyResult(task.id, "failed", 1.0, None, legacy.INTERRUPTED_DETAIL, None, None, None, interrupted=True)

                def stopped():
                    handlers.append(signal.getsignal(signal.SIGINT))
                    threading.Timer(CHILD_SECONDS, held.set).start()

                with mock.patch.object(legacy, "run_legacy", held_adapter), interrupts(count, lambda: len(inside) >= 2 * count), stop_wakes(stopped):
                    summary, results, output = self.run_batch(output=self.root / f"out-{count}", concurrency=2)
                # The batch stopped at the first interrupt. The handler of the signal ignores the ones that come again.
                self.assertTrue(handlers and set(handlers) == {signal.SIG_IGN})
                # The batch waited for the two children in flight, as it does after the first interrupt: each one
                # states its charge, and the third task did not start.
                self.assertEqual(sorted((result["status"], result["reason"], result["spend"]) for result in results), [("cancelled", "interrupted", CHARGED)] * 2 + [("not_admitted", "interrupted", None)])
                self.assertEqual((summary["budget"]["unknown_usd"], summary["budget"]["reserved_usd"], summary["ok"]), (1.0, 0.0, False))
                # Each reservation ended one time, and no task of the batch is alive after the batch.
                reservations.assert_ended()
                self.assertEqual(pool_threads(), [])
                stated.append(files_agree(output))
        # The batch with two interrupts states the same spend, the same unfinished work and the same budget.
        self.assertEqual(stated[1], stated[0])

    def test_a_task_that_waits_for_the_budget_ends_at_the_interrupt_while_a_child_is_in_flight(self):
        # Either task can be the first that the budget admits. Its child stays in flight, and the other task waits.
        self.dataset(["hang", "hang"])
        output, held, inside, disarmed = self.output(), threading.Event(), threading.Event(), threading.Event()
        written = []

        def held_adapter(command, task, report, usage, **keywords):
            # The child in flight ends only when the test lets it go.
            inside.set()
            held.wait(30)
            return legacy.LegacyResult(task.id, "failed", 1.0, None, legacy.INTERRUPTED_DETAIL, None, None, None, interrupted=True)

        def let_go():
            # The result of the task that waits must be in its file while the child is still in flight.
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not (output / batch.TASKS_FILE).is_file():
                time.sleep(0.01)
            written.append((output / batch.TASKS_FILE).is_file())
            held.set()

        def interrupt(signum, frame):
            raise KeyboardInterrupt

        def interrupt_later():
            inside.wait(30)
            # The other task had the time to wait for the budget.
            if disarmed.wait(0.1):
                return
            os.kill(os.getpid(), signal.SIGALRM)

        previous = signal.signal(signal.SIGALRM, interrupt)
        letting = threading.Thread(target=let_go, daemon=True)
        armed = threading.Thread(target=interrupt_later, daemon=True)
        letting.start()
        armed.start()
        try:
            # One child at a time fits in the budget.
            with mock.patch.object(legacy, "run_legacy", held_adapter):
                summary, results, _ = self.run_batch(output=output, budget_usd=0.5, concurrency=2)
        finally:
            # The thread is done before the earlier handler of the signal is back.
            disarmed.set()
            held.set()
            armed.join(60)
            letting.join(60)
            signal.signal(signal.SIGALRM, previous)
        self.assertEqual(written, [True])
        self.assertEqual(sorted((result["status"], result["reason"]) for result in results), [("cancelled", "interrupted"), ("not_admitted", "interrupted")])
        self.assertEqual((summary["budget"]["unknown_usd"], summary["budget"]["reserved_usd"]), (0.5, 0.0))

    def test_the_grading_stage_reads_the_stored_reports_after_the_legacy_stage(self):
        from eval.tests.judge_stub import JudgeStub

        self.dataset(["completed", "noreport"])
        judge = JudgeStub()
        summary, results, output = self.run_batch(judge=judge)
        self.assertEqual(judge.calls, [("d-0", "d-0:0")])
        self.assertEqual([result["grading"]["status"] for result in results], ["graded", "not_graded"])
        self.assertEqual(read(output / "verdicts" / "draco" / "d-0.jsonl")["met"], True)
        # One budget covers the legacy stage and the grading stage.
        self.assertEqual((summary["budget"]["unknown_usd"], summary["budget"]["known_usd"], summary["budget"]["available_usd"]), (1.0, 0.01, 4.99))
        self.assertEqual(read(output / batch.RUN_FILE)["judge"], {"name": "stub", "model": "stub-model", "price_usd": 0.01, "judge_sha256": grading.judge_sha256(judge)})

    def test_without_a_checkout_or_a_command_the_batch_does_not_start(self):
        self.dataset(["completed"])
        for members, message in ((dict(command=None), "Give --checkout"), (dict(task_reserve_usd=0), "task-reserve-usd must be above zero"), (dict(retrieval=" "), "--retrieval"), (dict(concurrency=0), "concurrency must be 1 or more"), (dict(limit=0), "limit must be 1 or more"), (dict(timeout_seconds=0), "timeout-s must be 1 or more"), (dict(max_sources=0), "max-sources must be 1 or more"), (dict(depth="standard"), "depth must be quick or deep"), (dict(budget_usd=0), "budget of a batch must be above zero")):
            with self.subTest(members=members):
                with self.assertRaises(ValueError) as caught:
                    self.run_batch(**members)
                self.assertIn(message, str(caught.exception))
        self.assertFalse(self.output().exists())
        self.assertEqual(self.lines(), [])

    def test_with_a_checkout_the_batch_runs_the_bridge_of_the_upstream_checkout(self):
        self.dataset(["completed"])
        checkout = self.root / "checkout"
        checkout.mkdir()
        report, usage = legacy.report_paths(self.output() / batch.REPORTS, "draco", "d-0")
        done = legacy.LegacyResult("d-0", "completed", 0.2, 0, None, report, usage, None)
        with mock.patch.object(legacy, "run_legacy", return_value=done) as adapter, contextlib.redirect_stdout(io.StringIO()):
            legacy.legacy_batch(self.options(command=None, checkout=checkout))
        adapter.assert_called_once()
        arguments = adapter.call_args.kwargs
        # The command is that of the upstream bridge, and the child runs in the root of the checkout.
        self.assertEqual(adapter.call_args.args[0], ["bun", "run", str(checkout.resolve() / "src" / "bench.ts")])
        self.assertEqual((arguments["directory"], arguments["timeout"], arguments["depth"], arguments["max_sources"]), (checkout, 900, "quick", 10))
        self.assertIsNotNone(arguments["stop"])
        run = read(self.output() / batch.RUN_FILE)
        self.assertEqual((run["legacy_baseline"]["stand_in"], run["legacy_baseline"]["checkout"], run["legacy_baseline"]["command"]), (False, str(checkout.resolve()), ["bun", "run", str(checkout.resolve() / "src" / "bench.ts")]))
        self.assertEqual((run["legacy_baseline"]["commit"], run["legacy_baseline"]["matches_manifest_commit"]), (None, None))

    def test_the_baseline_record_compares_the_commit_of_the_checkout_with_that_of_the_manifest(self):
        checkout = self.root / "checkout"
        checkout.mkdir()
        git = ["git", "-C", str(checkout)]
        subprocess.run([*git, "init", "-q"], check=True, capture_output=True)
        subprocess.run([*git, "-c", "user.name=tests", "-c", "user.email=tests@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"], check=True, capture_output=True)
        commit = batch.git_head(checkout)
        self.assertRegex(commit, r"^[0-9a-f]{40}$")
        options = self.options(command=None, checkout=checkout)
        record = legacy.baseline_record(options, COMMAND, commit)
        self.assertEqual((record["commit"], record["matches_manifest_commit"], record["uses_v1"], record["entry"]), (commit, True, False, "src/bench.ts"))
        self.assertFalse(legacy.baseline_record(options, COMMAND, UPSTREAM_COMMIT)["matches_manifest_commit"])
        self.assertEqual(legacy.baseline_of(UPSTREAM_COMMIT), {"name": "upstream-single-agent", "harness": "single agent loop", "entry": "src/bench.ts", "uses_v1": False, "manifest_commit": UPSTREAM_COMMIT})

    def test_the_batch_gives_the_path_of_its_output_directory_to_the_output_at_once(self):
        class Output(io.StringIO):
            # A batch that runs for hours states its directory before its end, also when its output goes to a file.
            flushes = 0

            def flush(self):
                self.flushes += 1

        self.dataset(["completed"])
        printed = Output()
        with contextlib.redirect_stdout(printed):
            legacy.legacy_batch(self.options())
        self.assertEqual(printed.getvalue().splitlines()[0], f"Output: {self.output()}")
        self.assertEqual(printed.flushes, 1)

    def test_the_smallest_options_that_are_valid_pass_the_check(self):
        # One is the smallest count and the smallest limit of time. One micro-USD is the smallest amount.
        legacy.check_options(self.options(limit=1, concurrency=1, timeout_seconds=1, max_sources=1, budget_usd=0.000001, task_reserve_usd=0.000001, depth="deep", cache_condition="warm"))
        with self.assertRaises(ValueError):
            legacy.check_options(self.options(depth="survey"))

    def test_a_result_of_the_adapter_and_the_options_of_a_batch_cannot_change(self):
        result = legacy.LegacyResult("d-0", "completed", 0.2, 0, None, None, None, None)
        options = self.options()
        with self.assertRaises(dataclasses.FrozenInstanceError):
            result.status = "failed"
        with self.assertRaises(dataclasses.FrozenInstanceError):
            options.timeout_seconds = 1

    def test_a_command_option_that_is_not_a_list_of_strings_is_refused_before_the_batch(self):
        output = self.root / "refused"
        for value in ("[]", "[1]", '"text"', "{}"):
            with self.subTest(value=value), contextlib.redirect_stdout(io.StringIO()) as printed, contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
                cli.main(["bench-legacy", "--command", value, "--task-reserve-usd", "0.25", "--retrieval", RETRIEVAL, "--output", str(output)])
            # The batch did not start, so the command prints no path of an output directory.
            self.assertEqual((stopped.exception.code, printed.getvalue()), (1, ""))
            self.assertEqual(printed_error.getvalue().splitlines()[-1], f"bench-legacy: --command must be a JSON list of strings with a program, not {value!r}.")
        self.assertFalse(output.exists())

    def test_the_command_exits_with_zero_when_the_work_is_complete_and_with_one_when_it_is_not(self):
        self.dataset(["completed", "noreport"])
        output = self.root / "cli"
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            code = cli.main(["bench-legacy", "--command", json.dumps(COMMAND), "--task-reserve-usd", "0.25", "--manifest", str(self.manifest), "--cache", str(self.cache), "--output", str(output), "--retrieval", RETRIEVAL, "--build", "test-build", "--cache-prefix", "bench-cli", "--condition", "search=parallel,exa"])
        self.assertEqual(code, 1)
        self.assertIn(f"Output: {output}", printed.getvalue())
        self.assertIn("Unfinished work: 1 entries.", printed.getvalue())
        self.assertIn("draco:d-1: research failed (no_report).", printed.getvalue())
        run = read(output / batch.RUN_FILE)
        self.assertRegex(run["batch_id"], r"^\d{8}T\d{6}Z-[0-9a-f]{4}$")
        self.assertEqual((run["retrieval"]["cache_key_prefix"], run["conditions"], run["task_reserve_usd"]), ("bench-cli", {"search": "parallel,exa"}, 0.25))
        self.assertEqual(sorted(line["cache"] for line in self.lines()), ["bench-cli:draco:d-0", "bench-cli:draco:d-1"])
        with contextlib.redirect_stdout(io.StringIO()) as printed, contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            cli.main(["bench-legacy", "--command", "not a list", "--task-reserve-usd", "0.25", "--retrieval", RETRIEVAL, "--output", str(self.root / "other")])
        self.assertEqual(stopped.exception.code, 1)
        self.assertIn("--command must be a JSON list of strings", printed_error.getvalue())
        self.assertFalse((self.root / "other").exists())
        # Without `--output`, the directory of the batch is new under the default path, and its name is the identifier.
        with mock.patch.object(batch, "DEFAULT_OUTPUT", self.root / "default"), contextlib.redirect_stdout(io.StringIO()) as printed:
            code = cli.main(["bench-legacy", "--command", json.dumps(COMMAND), "--task-reserve-usd", "0.25", "--manifest", str(self.manifest), "--cache", str(self.cache), "--retrieval", RETRIEVAL, "--build", "test-build", "--limit", "1"])
        self.assertEqual(code, 0)
        self.assertIn("Unfinished work: none.", printed.getvalue())
        (default,) = (self.root / "default").iterdir()
        self.assertEqual(read(default / batch.RUN_FILE)["batch_id"], default.name)


@unittest.skipUnless(Path("/proc/self").exists(), "These tests read the state of a process from the proc file system.")
class AdapterTests(unittest.TestCase):
    """ The adapter alone, with the stand-in process and the clock that the test gives. """

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="t031-adapter-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.report, self.usage = legacy.report_paths(self.root / "responses", "draco", "t-1")

    def run_task(self, topic, **members):
        return legacy.run_legacy(COMMAND, task(topic), self.report, self.usage, directory=self.root, cache_key="adapter:draco:t-1", **members)

    def test_the_seconds_of_a_task_come_from_the_clock_and_have_three_decimals(self):
        # The child ends between the second and the third call of the clock.
        result = self.run_task("completed", timeout=30, clock=iter([10.0, 10.1234569, 10.2469138]).__next__)
        self.assertEqual((result.status, result.seconds), ("completed", 0.247))

    def test_the_limit_of_time_ends_the_child_when_the_elapsed_time_equals_the_limit(self):
        # The adapter looks at its clock when a wait of the child ends. The second look is at the limit of one second.
        moments = iter([100.0, 100.5, 101.0, 101.1234569])
        result = self.run_task("hang", timeout=1, clock=lambda: next(moments))
        self.assertEqual((result.status, result.error, result.seconds), ("timed_out", "Timed out after 1 seconds.", 1.123))
        self.assertTrue(gone(json.loads(self.report.with_suffix(".pids").read_text(encoding="utf-8"))))

    def test_an_interrupt_that_comes_to_the_adapter_in_its_own_thread_stops_the_child(self):
        def interrupt(signum, frame):
            raise KeyboardInterrupt

        def interrupt_later():
            # The interrupt comes when the child is in flight.
            deadline = time.monotonic() + 30
            while not self.report.with_suffix(".pids").exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            os.kill(os.getpid(), signal.SIGALRM)

        previous = signal.signal(signal.SIGALRM, interrupt)
        armed = threading.Thread(target=interrupt_later, daemon=True)
        armed.start()
        started = time.monotonic()
        try:
            with self.assertRaises(KeyboardInterrupt):
                self.run_task("hang", timeout=60)
        finally:
            signal.signal(signal.SIGALRM, previous)
            armed.join(30)
        # The adapter stopped the child at once. It does not wait for the end of the child by itself.
        self.assertLess(time.monotonic() - started, 10)
        pids = json.loads(self.report.with_suffix(".pids").read_text(encoding="utf-8"))
        self.assertTrue(gone(pids))
        # The adapter collected the child. No zombie stays.
        self.assertTrue(collected(pids))

    def test_the_stop_of_the_batch_ends_the_wait_of_the_adapter_and_stops_the_child(self):
        stop, outcomes = threading.Event(), []

        def run():
            outcomes.append(self.run_task("hang", timeout=60, stop=stop))

        worker = threading.Thread(target=run, daemon=True)
        worker.start()
        # The stop comes while the child is in flight.
        deadline = time.monotonic() + 30
        while not self.report.with_suffix(".pids").exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        stop.set()
        # The wait has a limit of time, so an adapter that waits without end is a failure and not a hang of the test.
        worker.join(20)
        self.assertFalse(worker.is_alive(), "The adapter did not end after the stop of the batch.")
        pids = json.loads(self.report.with_suffix(".pids").read_text(encoding="utf-8"))
        self.assertTrue(gone(pids))
        self.assertTrue(collected(pids))
        self.assertEqual(len(outcomes), 1)
        self.assertEqual((outcomes[0].status, outcomes[0].error, outcomes[0].interrupted), ("failed", legacy.INTERRUPTED_DETAIL, True))

    def test_the_adapter_collects_each_child_that_it_stops(self):
        # A reference to a child keeps it as a zombie when the adapter does not collect it.
        children, real = [], subprocess.Popen

        def popen(*arguments, **keywords):
            children.append(real(*arguments, **keywords))
            return children[-1]

        def interrupting_clock():
            raise KeyboardInterrupt

        with mock.patch.object(legacy.subprocess, "Popen", popen):
            # The limit of time ended the first child. An interrupt came to the adapter before its second look.
            self.assertEqual(self.run_task("completed", timeout=1, clock=iter([100.0, 101.0, 101.0]).__next__).status, "timed_out")
            with self.assertRaises(KeyboardInterrupt):
                self.run_task("completed", timeout=30, clock=interrupting_clock)
        self.assertEqual(len(children), 2)
        for child in children:
            # The adapter waited for the child that it stopped. The child ended with the signal, and the system has no process with its identifier.
            self.assertEqual((child.returncode, Path(f"/proc/{child.pid}").exists()), (-signal.SIGKILL, False))

    def test_a_report_of_one_byte_is_a_report(self):
        result = self.run_task("one-byte", timeout=30)
        self.assertEqual((result.status, result.exit_code, result.report, result.usage), ("completed", 0, self.report, self.usage))
        self.assertEqual(self.report.read_text(encoding="utf-8"), "x")
        self.assertEqual(legacy.written(self.report, self.usage, self.report.with_suffix(".meta.json")), (self.report, self.usage, None))

class EarlierResultTests(unittest.TestCase):
    def test_a_task_is_skipped_only_when_its_earlier_result_is_complete_and_the_resume_rule_holds(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            report, usage = legacy.report_paths(root / batch.REPORTS, "draco", "d-0")
            report.parent.mkdir(parents=True)
            report.write_text(REPORT, encoding="utf-8")
            entry = ("draco", None, type("Task", (), {"id": "d-0"})())
            complete = {"benchmark": "draco", "id": "d-0", "status": batch.COMPLETED, "report": "reports/draco/d-0.md"}
            # The usage sidecar is not there.
            self.assertIsNone(legacy.earlier_result(entry, {"draco:d-0": complete}, root))
            usage.write_text("{}", encoding="utf-8")
            done = legacy.earlier_result(entry, {"draco:d-0": complete}, root)
            self.assertEqual((done["resumed"], done["report"], done["status"]), (True, "reports/draco/d-0.md", batch.COMPLETED))
            # A task that failed in the earlier part runs again, with or without a report.
            self.assertIsNone(legacy.earlier_result(entry, {"draco:d-0": {**complete, "status": batch.FAILED}}, root))
            self.assertIsNone(legacy.earlier_result(entry, {}, root))
            # A report of one byte is not empty.
            report.write_text("x", encoding="utf-8")
            self.assertEqual(legacy.earlier_result(entry, {"draco:d-0": complete}, root)["resumed"], True)
            report.write_text("", encoding="utf-8")
            self.assertIsNone(legacy.earlier_result(entry, {"draco:d-0": complete}, root))
