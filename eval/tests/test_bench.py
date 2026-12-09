import contextlib
import dataclasses
import hashlib
import importlib.util
import io
import itertools
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock
import uuid

from eval.harness import __main__ as cli, batch, datasets, grading, runner, scoring
from eval.harness.budget import GRADING, RESEARCH, BatchBudget
from eval.harness.client import RUNS, ApiProblem, ApiTransportError, Client
from eval.tests.api_stub import ApiStub, CREATE_PROBLEMS, FAST, DEEP, TERMINAL
from eval.tests.bench_fixtures import UPSTREAM_COMMIT, BatchWatchdog, dataset_of, outside_each_work_tree, rows_of
from eval.tests.judge_stub import JudgeStub

RETRIEVAL = "Parallel search with Exa as the complementary retrieval, in the test."
WAIT_SECONDS = 10
REPORT = "# Report of {topic}\n\nThe stub wrote this report.\n"
FAST_USAGE = {"known_usd": 0.0125, "unknown_usd": 0.0005, "reservation_usd": 0.35}


def problem(code, status, path=None, issues=None):
    body = {"type": f"https://durable-researcher.local/problems/{code}", "detail": "The detail."}
    body.update({"path": path} if path is not None else {})
    body.update({"issues": issues} if issues is not None else {})
    return ApiProblem(status, body)


def work_tree(prefix: str, files: dict[str, str]) -> Path:
    """ A new Git work tree under the directory of the tests. Its first commit holds `files`. """
    tree = Path(tempfile.mkdtemp(prefix=prefix))
    for name, content in files.items():
        (tree / name).parent.mkdir(parents=True, exist_ok=True)
        (tree / name).write_text(content, encoding="utf-8")
    git = ["git", "-C", str(tree)]
    subprocess.run([*git, "init", "-q"], check=True, capture_output=True)
    subprocess.run([*git, "add", "-A"], check=True, capture_output=True)
    subprocess.run([*git, "-c", "user.name=tests", "-c", "user.email=tests@example.invalid", "commit", "-q", "-m", "base"], check=True, capture_output=True)
    return tree


def status_of(tree: Path) -> list[str]:
    """ The lines of the status of Git in its text format, sorted. Each path starts at the root of the work tree. Git quotes a name with characters that are not of ASCII, whatever the configuration of the machine. """
    status = subprocess.run(["git", "-C", str(tree), "-c", "core.quotePath=true", "status", "--porcelain", "--untracked-files=all"], check=True, capture_output=True)
    return sorted(status.stdout.decode("utf-8").splitlines())


def changes_digest(changes: dict[bytes, bytes | None]) -> str:
    """
    The digest of the build for one change at each line of the status, in the order of the lines: the line and a NUL
    byte, then the digest of the bytes of the file in the work tree. A deleted file adds nothing. The line of a rename
    holds a NUL byte and the earlier path after the new path.
    """
    digest = hashlib.sha256()
    for line, content in sorted(changes.items()):
        digest.update(line + b"\0" + (hashlib.sha256(content).digest() if content is not None else b""))
    return digest.hexdigest()


class HelperTests(unittest.TestCase):
    def setUp(self):
        BatchWatchdog().install(self)

    def test_the_scope_of_a_problem_separates_the_prompt_of_a_task_from_the_deployment(self):
        topic = {"path": "topic", "reason": "too_big", "message": "too long"}
        cases = [
            (problem("bad_request", 400, "topic"), "task"),
            (problem("bad_request", 400, None, [topic]), "task"),
            (problem("bad_request", 400, None, [topic, {"path": "harness.maxCostUsd"}]), "batch"),
            (problem("bad_request", 400, "harness.maxCostUsd"), "batch"),
            (problem("bad_request", 400), "batch"),
            (problem("conflict", 409), "task"),
            (problem("not_found", 404), "task"),
            (problem("unauthorized", 401), "batch"),
            (problem("harness_unavailable", 400), "batch"),
            (problem("internal_error", 500), "batch"),
            (problem("unsupported_media_type", 415), "batch"),
        ]
        self.assertEqual([runner.scope_of(member) for member, _ in cases], [scope for _, scope in cases])

    def test_the_charge_of_a_run_is_known_only_when_its_usage_states_a_total_and_its_reservations_in_flight(self):
        self.assertEqual(runner.charge_of({}), (None, 0.0))
        self.assertEqual(runner.charge_of({"usage": {"estimatedCostUsd": 0.2, "pendingReservationCostUsd": 0.01}}), (0.2, 0.01))
        # A call that reached its provider and stated no charge has an uncertain charge. The runner counts it as a part that is not known.
        self.assertEqual(runner.charge_of({"usage": {"estimatedCostUsd": 0.2, "pendingReservationCostUsd": 0.01, "uncertainCostUsd": 0.005}}), (0.2, 0.015))
        # A usage without both amounts is not of the contract. Its charge is then not known. A boolean is not an amount.
        for usage in ({"estimatedCostUsd": 0.2}, {"pendingReservationCostUsd": 0.01}, {"estimatedCostUsd": "0.2"}, {"estimatedCostUsd": -1}, {"estimatedCostUsd": True, "pendingReservationCostUsd": False}):
            self.assertEqual(runner.charge_of({"usage": usage}), (None, 0.0), usage)

    def test_the_usage_of_the_stand_in_states_each_member_that_the_contract_requires(self):
        # The runner reads a member of the usage with a default, so a member that the stand-in does not state causes no error in a test.
        contract = json.loads((Path(__file__).resolve().parents[2] / "src" / "api" / "openapi.json").read_text(encoding="utf-8"))
        required = contract["components"]["schemas"]["RunUsage"]["required"]
        with ApiStub(delay=0) as stub:
            run = Client(stub.origin, attempts=1).create_run({"topic": "a question", "harness": {"type": "massively_parallel"}}, "usage-members-key")
        self.assertEqual(run["status"], "completed")
        self.assertEqual(sorted(set(required) - set(run["usage"])), [])

    def test_the_seconds_between_two_times_of_the_api(self):
        self.assertEqual(runner.seconds_between("2026-12-01T10:00:00.000Z", "2026-12-01T10:00:01.500Z"), 1.5)
        self.assertEqual(runner.seconds_between("2026-12-01T10:00:00Z", "2026-12-01T10:00:02.250Z"), 2.25)
        # The seconds have three decimals.
        self.assertEqual(runner.seconds_between("2026-12-01T10:00:00.000Z", "2026-12-01T10:00:00.123456Z"), 0.123)
        self.assertIsNone(runner.seconds_between(None, "2026-12-01T10:00:00Z"))

    def test_the_request_of_a_plan_holds_the_prompt_and_no_other_member_of_the_task(self):
        plan = runner.Plan("quick", "balanced", "default", 0.35, 60000, 120, {})
        self.assertEqual(
            plan.request("What is the toll?"),
            {"topic": "What is the toll?", "depth": "quick", "optimizeFor": "balanced", "harness": {"type": "massively_parallel", "reportWriterMode": "default", "maxCostUsd": 0.35, "maxWallClockMs": 60000}},
        )
        self.assertEqual((plan.mode, runner.Plan("deep", "balanced", "default", 1.5, 120000, 180, {}).mode), ("fast", "deep"))

    def test_stopping_a_run_confirms_a_run_that_is_gone_and_does_not_confirm_an_unreachable_one(self):
        with ApiStub(usage=False, delay=3600, drop_reads={"lost"}) as stub:
            client = Client(stub.origin, attempts=1)
            gone = runner.stop_run(client, "gone", sleep=lambda seconds: None)
            self.assertEqual((gone["requested"], gone["confirmed"], gone["run"], gone["error"]), (True, True, None, None))
            lost = runner.stop_run(client, client.create_run({"topic": "lost", "harness": {"type": "massively_parallel"}}, "stop-run-key-1")["id"], sleep=lambda seconds: None)
            self.assertEqual((lost["requested"], lost["confirmed"], lost["run"]), (False, False, None))
            self.assertIn("got no answer", lost["error"])
            kept = client.create_run({"topic": "kept", "harness": {"type": "massively_parallel"}}, "stop-run-key-2")
            stopped = runner.stop_run(client, kept["id"], sleep=lambda seconds: None)
            self.assertEqual((stopped["requested"], stopped["confirmed"], stopped["run"]["status"], stopped["run"]["stopReason"]), (True, True, "cancelled", "user_finalize"))

            def blind(run_id):
                raise ApiTransportError("got no answer")

            # The read that comes after the cancel fails. The terminal status that the cancel stated stays confirmed.
            kept = client.create_run({"topic": "kept", "harness": {"type": "massively_parallel"}}, "stop-run-key-3")["id"]
            stopped = runner.stop_run(SimpleNamespace(cancel_run=client.cancel_run, get_run=blind), kept, sleep=lambda seconds: None)
            self.assertEqual((stopped["requested"], stopped["confirmed"], stopped["run"]["id"], stopped["error"]), (True, True, kept, None))

            def revived(run_id):
                return {**client.get_run(run_id), "status": "running"}

            # The read after the cancel states a status that is not terminal. The stop is not confirmed, and the
            # snapshot of the cancel is not a result.
            kept = client.create_run({"topic": "kept", "harness": {"type": "massively_parallel"}}, "stop-run-key-4")["id"]
            stopped = runner.stop_run(SimpleNamespace(cancel_run=client.cancel_run, get_run=revived), kept, sleep=lambda seconds: None)
            self.assertEqual((stopped["requested"], stopped["confirmed"], stopped["run"], stopped["error"]), (True, False, None, "The API states the status 'running' for the run after the cancel."))

    def test_the_stop_of_a_run_waits_between_its_attempts_and_does_not_repeat_a_refusal(self):
        with ApiStub(delay=3600, refuse_cancel={"refused"}) as stub:
            client = Client(stub.origin, attempts=1)

            def create(topic, key):
                return client.create_run({"topic": topic, "harness": {"type": "massively_parallel"}}, key)["id"]

            def cancel_requests():
                return sum(method == "POST" and path.endswith("/actions/cancel") for method, path, *_ in stub.requests)

            waits = []
            # A cancel that ends the run needs one request and no wait. Its seconds have three decimals.
            kept = create("kept", "stop-attempts-1")
            stopped = runner.stop_run(client, kept, sleep=waits.append, clock=iter([10.0, 10.1234569]).__next__)
            self.assertEqual((stopped["requested"], stopped["confirmed"], stopped["run"]["id"], stopped["error"], waits, cancel_requests(), stopped["seconds"]), (True, True, kept, None, [], 1, 0.123))
            # The API does not end the run. The runner repeats the cancel two times, with a wait before each repetition.
            stubborn = create("stubborn", "stop-attempts-2")
            stopped = runner.stop_run(client, stubborn, sleep=waits.append)
            self.assertEqual((stopped["requested"], stopped["confirmed"], waits, cancel_requests()), (True, False, [2.0, 2.0], 4))
            # The snapshot of a status that is not terminal is not a result of the stop.
            self.assertIsNone(stopped["run"])
            self.assertNotIn(stub.run(stubborn)["status"], TERMINAL)
            self.assertEqual(stopped["error"], "The API stated no terminal status for the run after 3 cancel requests.")
            # Another problem does not change by a repetition: one request, no wait, and no run in the result.
            waits.clear()
            refused = create("refused", "stop-attempts-3")
            stopped = runner.stop_run(client, refused, sleep=waits.append)
            self.assertEqual((stopped["requested"], stopped["confirmed"], stopped["run"], waits, cancel_requests()), (False, False, None, [], 5))
            self.assertEqual(stopped["error"], "conflict: The run cannot stop now.")

    def test_the_options_of_a_batch_have_their_defaults_and_cannot_change(self):
        defaults = runner.HttpOptions(api="http://127.0.0.1:1", output="out", retrieval="the conditions of the test")
        self.assertEqual(
            vars(defaults),
            {
                "api": "http://127.0.0.1:1", "output": "out", "retrieval": "the conditions of the test", "api_key": None,
                "manifest": batch.MANIFESTS / "development-v1.json", "cache": batch.DEFAULT_CACHE, "limit": None,
                "depth": "quick", "optimize_for": "balanced", "writer_mode": "default", "sota_writer_label": None, "max_cost_usd": None,
                "max_wall_clock_ms": None,
                "budget_usd": 6.0, "concurrency": 4, "timeout_seconds": None, "poll_interval_seconds": 1.0, "pause_seconds": 0.0,
                "request_timeout_seconds": 15.0, "request_attempts": 3, "build": None, "conditions": (),
            },
        )
        readme = " ".join((batch.EVAL / "README.md").read_text(encoding="utf-8").split())
        for text in ("Each request to the API has a limit of 15 seconds.", "a request that fails at most three times", "The stage makes at most four calls of the judge at one time.", "The research stage and the grading stage share one budget."):
            self.assertIn(text, readme)
        for frozen in (defaults, runner.Plan("quick", "balanced", "default", 0.35, 60000, 120, {})):
            with self.assertRaises(dataclasses.FrozenInstanceError):
                frozen.depth = "deep"

    def test_an_interrupt_that_comes_while_the_tasks_are_given_to_the_pool_leaves_the_rest_not_admitted(self):
        entries = [("draco", {}, SimpleNamespace(id=f"d-{position}", row=position)) for position in range(5)]
        submitted, seen = [], []
        released = threading.Event()

        class Pool(batch.ThreadPoolExecutor):
            def submit(self, function, *arguments):
                submitted.append(len(submitted))
                if len(submitted) == 3:
                    raise KeyboardInterrupt
                return super().submit(function, *arguments)

        def work(position, entry):
            # Each task in flight waits until the batch stops.
            released.wait(5)
            seen.append(released.is_set())
            return batch.result_of(entry, batch.COMPLETED, spend={"known_usd": 0.0, "unknown_usd": 0.0, "reservation_usd": 0.1})

        root = Path(tempfile.mkdtemp(prefix="t031-pool-"))
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        recorder = batch.Recorder(root, BatchBudget(1.0))
        with mock.patch.object(batch, "ThreadPoolExecutor", Pool), self.assertRaises(KeyboardInterrupt):
            batch.in_pool(entries, work, concurrency=2, recorder=recorder, on_interrupt=released.set)
        results = recorder.results(entries)
        self.assertEqual([result["status"] for result in results], ["completed", "completed", "not_admitted", "not_admitted", "not_admitted"])
        self.assertEqual([(result["reason"], result["detail"], result["spend"]) for result in results[2:]], [("interrupted", batch.INTERRUPTED_DETAIL, None)] * 3)
        self.assertEqual(seen, [True, True])

    def test_the_paths_of_the_harness_are_under_eval(self):
        # The tests are in `eval/tests/`. The default output is `eval/out/bench/`, and `.gitignore` keeps it out.
        evaluation = Path(__file__).resolve().parents[1]
        self.assertEqual((batch.EVAL, batch.MANIFESTS, batch.DEFAULT_OUTPUT), (evaluation, evaluation / "manifests", evaluation / "out" / "bench"))

    def test_the_default_cache_is_that_of_the_environment_or_that_of_the_home_directory(self):
        def cache_of(environment):
            # The module reads the environment when it starts. A copy of the module under another name reads it again.
            spec = importlib.util.spec_from_file_location("eval.harness.batch_copy", batch.__file__)
            module = importlib.util.module_from_spec(spec)
            with mock.patch.dict(os.environ, environment):
                spec.loader.exec_module(module)
            return module.DEFAULT_CACHE

        self.assertEqual(cache_of({"XDG_CACHE_HOME": "/cache-of-the-test"}), Path("/cache-of-the-test") / "deep-sprinter" / "datasets")
        self.assertEqual(cache_of({"XDG_CACHE_HOME": ""}), Path.home() / ".cache" / "deep-sprinter" / "datasets")

    def test_a_percentile_is_on_the_line_between_two_values_and_has_four_decimals(self):
        self.assertEqual((batch.percentile([], 0.5), batch.percentile([7], 0.9)), (None, 7))
        # The median of four values is at position 1.5. It is the middle of the second and the third value.
        self.assertEqual([batch.percentile([4, 1, 3, 2], fraction) for fraction in (0, 0.5, 0.9, 1)], [1, 2.5, 3.7, 4])
        self.assertEqual(batch.percentile([0, 1, 2], 1 / 3), 0.6667)

    def test_a_distribution_has_four_decimals_and_does_not_count_a_value_that_is_missing(self):
        self.assertEqual(batch.distribution([]), {"count": 0, "median": None, "p90": None, "min": None, "max": None})
        third = 1 / 3
        near = [None, third - 0.00001, third, third + 0.00001, None]
        self.assertEqual(batch.distribution(near), {"count": 3, "median": 0.3333, "p90": 0.3333, "min": 0.3333, "max": 0.3333})
        self.assertEqual(batch.distribution([1, 10, 3, 2]), {"count": 4, "median": 2.5, "p90": 7.9, "min": 1, "max": 10})

    def test_an_admission_states_its_wait_in_milliseconds_and_ends_when_the_batch_stops(self):
        budget = BatchBudget(1.0)
        stop = batch.Stopped()
        stop.add_waker(budget.wake)
        with mock.patch.object(batch.time, "monotonic", side_effect=[100.0, 100.1234569]):
            admission, seconds = batch.admit(budget, 0.35, RESEARCH, "draco:d-0", stop=stop)
        self.assertEqual((admission.usd, seconds), (0.35, 0.123))
        # A charge of 0.7 USD leaves 0.3 USD. No reservation is in flight, so no room can come for 0.5 USD. The
        # admission ends at once.
        admission.settle(0.7)
        with mock.patch.object(batch.time, "monotonic", side_effect=[200.0, 200.0004999]):
            self.assertEqual(batch.admit(budget, 0.5, RESEARCH, "draco:d-1", stop=stop), (None, 0.0))
        # A reservation is in flight, so room can come. The admission waits until the batch stops.
        budget.admit(0.2, RESEARCH, "draco:d-2")
        answer = []
        with mock.patch.object(batch.time, "monotonic", side_effect=[300.0, 300.5]):
            waiter = threading.Thread(target=lambda: answer.append(batch.admit(budget, 0.25, RESEARCH, "draco:d-3", stop=stop)), daemon=True)
            waiter.start()
            time.sleep(0.05)
            self.assertEqual(answer, [])
            stop.stop("timeout", "The limit of time of the batch came.")
            waiter.join(WAIT_SECONDS)
        self.assertEqual(answer, [(None, 0.5)])
        # The batch stopped, so nothing is admitted.
        self.assertEqual(batch.admit(budget, 0.05, RESEARCH, "draco:d-4", stop=stop), (None, 0.0))

    def test_a_waker_runs_one_time_when_the_batch_stops_and_at_once_when_the_batch_already_stopped(self):
        stop = batch.Stopped()
        calls = []
        stop.add_waker(lambda: calls.append(f"first {stop.reason} {stop.detail}"))
        stop.stop("timeout", "The limit of time of the batch came.")
        stop.stop("later", "The first reason stays.")
        self.assertEqual(calls, ["first timeout The limit of time of the batch came."])
        stop.add_waker(lambda: calls.append(f"late {stop.reason}"))
        self.assertEqual(calls, ["first timeout The limit of time of the batch came.", "late timeout"])
        self.assertEqual((stop.reason, stop.detail), ("timeout", "The limit of time of the batch came."))

    def test_the_recorder_writes_each_result_as_it_comes_and_charges_the_reservation_of_a_task_without_a_result(self):
        root = Path(tempfile.mkdtemp(prefix="t031-recorder-"))
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        entries = [("draco", {}, SimpleNamespace(id=f"d-{position}", row=position)) for position in range(3)]
        budget = BatchBudget(1.0)
        budget.admit(0.35, RESEARCH, "draco:d-0").settle(0.3)
        budget.admit(0.25, RESEARCH, "draco:d-2")
        recorder = batch.Recorder(root, budget)
        recorder.set(1, batch.result_of(entries[1], batch.NOT_ADMITTED, reason="budget", detail="No room.", spend=None))
        recorder.set(0, batch.result_of(entries[0], batch.COMPLETED, seconds=1.5, spend={"known_usd": 0.3, "unknown_usd": 0.0, "reservation_usd": 0.35}))
        # The file holds the results in the order of the tasks, and the budget as it is at that moment.
        self.assertEqual([(result["id"], result["status"]) for result in json.loads((root / batch.TASKS_FILE).read_text(encoding="utf-8"))], [("d-0", "completed"), ("d-1", "not_admitted")])
        self.assertEqual(json.loads((root / batch.BUDGET_FILE).read_text(encoding="utf-8"))["known_usd"], 0.3)
        results = recorder.results(entries)
        self.assertEqual([(result["id"], result["status"], result["reason"], result["detail"]) for result in results], [("d-0", "completed", None, None), ("d-1", "not_admitted", "budget", "No room."), ("d-2", "failed", "interrupted", batch.INTERRUPTED_DETAIL)])
        # The task without a result holds a reservation. Nothing will state its charge, so it is a charge that stays unknown.
        self.assertEqual((budget.reserved_usd, budget.known_usd, budget.unknown_usd, budget.available_usd), (0.0, 0.3, 0.25, 0.45))

    def test_a_task_of_the_manifest_whose_identifier_is_not_a_file_name_is_refused_before_the_batch(self):
        root = Path(tempfile.mkdtemp(prefix="t031-identifiers-"))
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        manifest, cache = dataset_of(root, ["one", "two"])
        # The identifier of a row of the dataset is that of the task. One with a path separator is valid data.
        rows = rows_of("draco", ["one", "two"], 1)
        rows[0] = rows[0].replace('"id": "d-0"', '"id": "d/0"')
        data = ("\n".join(rows) + "\n").encode("utf-8")
        (cache / "stub__bench" / "r1" / "draco.jsonl").write_bytes(data)
        manifest_data = json.loads(manifest.read_text(encoding="utf-8"))
        manifest_data["benchmarks"]["draco"]["sha256"] = hashlib.sha256(data).hexdigest()
        manifest_data["benchmarks"]["draco"]["tasks"][0]["id"] = "d/0"
        manifest.write_text(json.dumps(manifest_data), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "The identifier of a task is not a file name: 'd/0'"):
            batch.tasks_of(manifest, cache)
        self.assertEqual([task.id for _benchmark, _pin, task in batch.tasks_of(*dataset_of(root / "kept", ["one", "two"]))[2]], ["d-0", "d-1"])

    def test_the_summary_states_the_spend_to_a_micro_usd_and_the_latency_of_the_tasks_that_ended(self):
        entries = [("draco", {}, SimpleNamespace(id=f"d-{position}", row=position)) for position in range(5)]
        six = 0.0000006
        spend = {"known_usd": six, "unknown_usd": six, "reservation_usd": 0.35}
        graded = {"status": batch.GRADED, "reason": None, "detail": None, "known_usd": six, "unknown_usd": six}
        results = [
            batch.result_of(entries[0], batch.COMPLETED, seconds=1.0, spend=spend, grading=graded, first_finding_seconds=0.5),
            batch.result_of(entries[1], batch.FAILED, reason="no_report", detail="The report did not come.", seconds=3.0),
            # A task that an earlier part completed has no latency of this part, and no charge that this batch knows.
            batch.result_of(entries[2], batch.COMPLETED, resumed=True, spend={"known_usd": None, "unknown_usd": 0.0, "reservation_usd": 0.35}),
            # A task that timed out states the time up to the stop of its run. That time is the limit of the runner, so it is no latency.
            batch.result_of(entries[3], batch.TIMED_OUT, reason="timeout", detail="The runner cancelled the run at its time limit.", seconds=100.0, spend=spend, first_finding_seconds=40.0),
            batch.result_of(entries[4], batch.NOT_ADMITTED, reason="budget", detail="The budget has no room."),
        ]
        budget = BatchBudget(6.0)
        summary = batch.summarize({"batch_id": "b-1", "kind": "test"}, results, budget)
        self.assertEqual(summary["tasks"], {"total": 5, "attempted": 4, "resumed": 1, "not_admitted": 1})
        self.assertEqual(
            summary["research"],
            {
                "completed": 2, "partial": 0, "failed": 1, "cancelled": 0, "timed_out": 1, "not_admitted": 1, "reports": 0,
                "spend": {"known_usd": 0.000001, "unknown_usd": 0.000001, "tasks_without_a_known_spend": 1, "total_usd": 0.000002, "tasks_without_a_result": 1},
                # A task that failed ended too, so its latency is in the distribution. A task that timed out is apart, with its first finding.
                "latency_seconds": {"count": 2, "median": 2.0, "p90": 2.8, "min": 1.0, "max": 3.0},
                "first_finding_seconds": {"count": 1, "median": 0.5, "p90": 0.5, "min": 0.5, "max": 0.5},
            },
        )
        self.assertEqual(summary["grading"], {"requested": True, "graded": 1, "incomplete": 0, "incomplete_reasons": {}, "not_graded": 0, "spend_usd": {"known_usd": 0.000001, "unknown_usd": 0.000001}})
        self.assertEqual(summary["budget"], budget.as_json())
        self.assertEqual(summary["unfinished"], [
            {"task": "draco:d-1", "stage": "research", "status": "failed", "reason": "no_report", "detail": "The report did not come."},
            {"task": "draco:d-3", "stage": "research", "status": "timed_out", "reason": "timeout", "detail": "The runner cancelled the run at its time limit."},
            {"task": "draco:d-4", "stage": "research", "status": "not_admitted", "reason": "budget", "detail": "The budget has no room."},
        ])
        self.assertFalse(summary["ok"])
        self.assertEqual(
            batch.summary_lines(summary),
            [
                "test batch b-1: 5 tasks, 4 attempted, 1 not admitted, 1 resumed from an earlier part.",
                "Research: 2 completed, 0 partial, 1 failed, 0 cancelled, 1 timed out. 0 reports.",
                "Research spend: 0.000001 USD known, 0.000001 USD not known, charged at the reservation, in 1 tasks without a known charge.",
                "1 tasks ended without a result. The budget line charges their reservations as not known.",
                "Latency of 2 tasks that ended: median 2.0 s, p90 2.8 s, from 1.0 s to 3.0 s.",
                "Grading: 1 graded, 0 incomplete {}, 0 without a report. Spend: 0.000001 USD known, 0.000001 USD not known.",
                "Budget: 6.000000 USD. Spent 0.000000 USD, reserved 0.000000 USD, available 6.000000 USD.",
                "Unfinished work: 3 entries.",
                "  draco:d-1: research failed (no_report). The report did not come.",
                "  draco:d-3: research timed_out (timeout). The runner cancelled the run at its time limit.",
                "  draco:d-4: research not_admitted (budget). The budget has no room.",
            ],
        )

    def test_the_links_of_a_report_that_hold_an_answer_of_a_task_are_stated_in_its_result_and_in_the_summary(self):
        leaked = "https://github.com/steel-dev/atlas/blob/main/evals/reports/gpt-5.5/097-finance.md"
        task = "https://github.com/sabharwalrishabh/Multi-Turn-Evaluation-of-DRAs/blob/main/ablations/reports/reports_gpt4.1/task_001_v1.md"
        report = (
            "# A report\n\n## Sources\n\n"
            "- S1: A paper <https://arxiv.org/abs/2401.0001>\n"
            f"- S2: The report of another agent <{leaked}> (primary source)\n"
            f"- S3: A copy of that report <{leaked}>\n"
            f"- S4: A task of DRACO <{task}>\n"
        )
        # Each leaked link is stated once, in the order of the report.
        self.assertEqual(batch.leaked_links_of(report), [leaked, task])
        self.assertEqual(batch.leaked_links_of("# A report\n\n- S1: A paper <https://arxiv.org/abs/2401.0001>\n"), [])
        entries = [("draco", {}, SimpleNamespace(id=f"d-{position}", row=position)) for position in range(3)]
        results = [
            batch.result_of(entries[0], batch.COMPLETED, report="reports/draco/d-0.md", leaked_links=[leaked]),
            batch.result_of(entries[1], batch.COMPLETED, report="reports/draco/d-1.md", leaked_links=[]),
            # A task without a report has no links to state.
            batch.result_of(entries[2], batch.FAILED, reason="no_report", detail="The report did not come."),
        ]
        summary = batch.summarize({"batch_id": "b-1", "kind": "test"}, results, BatchBudget(6.0))
        self.assertEqual(summary["leaked_links"], {"reports_checked": 2, "cited": {"draco:d-0": [leaked]}})
        lines = batch.summary_lines(summary)
        self.assertIn("Leaked pages: 1 of 2 reports cite a page that holds an answer to its task.", lines)
        self.assertIn(f"  draco:d-0: {leaked}", lines)
        # The summary of a batch that an earlier build wrote states no leaked pages, and its lines have no count of them.
        del summary["leaked_links"]
        self.assertEqual([line for line in batch.summary_lines(summary) if line.startswith("Leaked pages")], [])

    def test_the_readme_states_the_patterns_of_the_pages_that_hold_the_answers_of_the_tasks(self):
        readme = (batch.EVAL / "README.md").read_text(encoding="utf-8")
        stated = [text.split("SEARCH_REFUSED_LINK_PATTERNS=", 1)[1] for text in readme.splitlines() if "SEARCH_REFUSED_LINK_PATTERNS=" in text]
        self.assertEqual([json.loads(value.strip().strip("'\"")) for value in stated], [list(datasets.ANSWER_PAGE_PATTERNS)])

    def test_the_commit_of_the_head_of_a_work_tree_is_text(self):
        # The harness is in a Git work tree, or in a copy of the tree without `.git`, as the copy of `bun run verify` is.
        # The rule of `git_head`: the commit is the text of `git rev-parse HEAD` when that command ends with status 0,
        # and it is `None` when the command fails. Outside a work tree, the command prints nothing and fails.
        head = subprocess.run(["git", "-C", str(batch.EVAL), "rev-parse", "HEAD"], capture_output=True, text=True)
        self.assertEqual((batch.git_head(batch.EVAL), batch.git_head("/")), (head.stdout.strip() if head.returncode == 0 else None, None))

    def test_git_finds_no_work_tree_above_the_directory_of_a_test(self):
        # The directory of a test is in the work tree of another repository when `TMPDIR` is. Git gives the commit of
        # that repository in that directory and in a checkout in it, until its search ends at the parent of the
        # directory of the test.
        work = Path(tempfile.mkdtemp(prefix="t121-ceiling-"))
        self.addCleanup(shutil.rmtree, work, ignore_errors=True)
        git = ["git", "-C", str(work)]
        subprocess.run([*git, "init", "-q"], check=True, capture_output=True)
        subprocess.run([*git, "-c", "user.name=tests", "-c", "user.email=tests@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"], check=True, capture_output=True)
        root = work / "t031-bench-01234567"
        (root / "checkout").mkdir(parents=True)
        self.assertRegex(batch.git_head(work), r"^[0-9a-f]{40}$")
        self.assertEqual((batch.git_head(root), batch.git_head(root / "checkout")), (batch.git_head(work),) * 2)
        with outside_each_work_tree(root):
            self.assertEqual((batch.git_head(root), batch.git_head(root / "checkout")), (None, None))

    def test_the_build_of_a_tree_with_no_change_is_not_dirty_from_each_directory_of_the_work_tree(self):
        # The harness is in `eval/`, below the root of its work tree, and it gives that directory to `build_of`.
        tree = work_tree("t031-tree-", {"eval/harness/batch.py": "print(1)\n", "src/main.ts": "before\n"})
        self.addCleanup(shutil.rmtree, tree, ignore_errors=True)
        clean = {"commit": batch.git_head(tree), "dirty": False, "changes": 0, "changes_sha256": None}
        self.assertEqual([batch.build_of(at) for at in (tree, tree / "eval", tree / "eval" / "harness", tree / "src")], [clean] * 4)
        self.assertEqual(batch.build_record(tree / "eval"), {"source": "tree", **clean})
        self.assertEqual(batch.build_record(tree / "eval", "abc123"), {"source": "option", "commit": "abc123", "dirty": None, "changes": None, "changes_sha256": None})
        with mock.patch.object(batch, "git_head", return_value=None), self.assertRaisesRegex(ValueError, "is not a Git work tree. Give the commit of the build with --build."):
            batch.build_record(tree / "eval")
        # A repository with a commit and without a work tree has no tree to build. Git states no status there, so the
        # record must not state a tree with no change.
        subprocess.run(["git", "-C", str(tree), "config", "core.bare", "true"], check=True, capture_output=True)
        with self.assertRaisesRegex(ValueError, "is not a Git work tree. Give the commit of the build with --build."):
            batch.build_record(tree / "eval")

    def test_the_digest_of_the_build_holds_the_bytes_of_each_changed_file_from_the_root_of_the_work_tree(self):
        tree = work_tree("t031-tree-", {"eval/harness/batch.py": "print(1)\n", "src/changed.ts": "before\n", "src/deleted.ts": "gone\n", "old.txt": "before\n"})
        self.addCleanup(shutil.rmtree, tree, ignore_errors=True)
        head = batch.git_head(tree)

        def put(name: str, content: str) -> None:
            (tree / name).write_text(content, encoding="utf-8")

        # One new file makes the tree dirty. Its bytes are a part of the digest.
        put("Zones.txt", "a new file\n")
        one = changes_digest({b"?? Zones.txt": b"a new file\n"})
        self.assertEqual(batch.build_of(tree / "eval"), {"commit": head, "dirty": True, "changes": 1, "changes_sha256": one})
        # A file below `eval/` and a file outside it change, a file has a new name, and a file is gone. The paths of the
        # status start at the root of the work tree, so the harness reads each file from that root and not from `eval/`.
        put("eval/harness/batch.py", "print(2)\n")
        put("src/changed.ts", "A\n")
        (tree / "src" / "deleted.ts").unlink()
        subprocess.run(["git", "-C", str(tree), "mv", "old.txt", "new.txt"], check=True, capture_output=True)
        self.assertEqual(status_of(tree), [" D src/deleted.ts", " M eval/harness/batch.py", " M src/changed.ts", "?? Zones.txt", "R  old.txt -> new.txt"])
        changes = {
            b" M eval/harness/batch.py": b"print(2)\n",
            b" M src/changed.ts": b"A\n",
            b" D src/deleted.ts": None,
            b"R  new.txt\0old.txt": b"before\n",
            b"?? Zones.txt": b"a new file\n",
        }
        first = batch.build_of(tree / "eval")
        self.assertEqual((first, batch.build_of(tree)), ({"commit": head, "dirty": True, "changes": 5, "changes_sha256": changes_digest(changes)},) * 2)
        # The same paths with other bytes give another digest.
        put("eval/harness/batch.py", "print(3)\n")
        put("src/changed.ts", "B\n")
        other = {**changes, b" M eval/harness/batch.py": b"print(3)\n", b" M src/changed.ts": b"B\n"}
        second = batch.build_of(tree / "eval")["changes_sha256"]
        self.assertEqual((second, second != first["changes_sha256"]), (changes_digest(other), True))
        # The line of the status is a part of the digest. Another path with the same bytes gives another digest.
        (tree / "Zones.txt").rename(tree / "Zones2.txt")
        moved = dict(other)
        moved[b"?? Zones2.txt"] = moved.pop(b"?? Zones.txt")
        self.assertEqual(batch.build_of(tree / "eval")["changes_sha256"], changes_digest(moved))
        # The text format of the status quotes some names, and it states a new directory as one line. The bytes of a file
        # with such a name, in a new directory, are a part of the digest too.
        (tree / "src" / "new").mkdir()
        put('src/new/Zon"sé.md', "A\n")
        self.assertEqual(
            status_of(tree),
            [' D src/deleted.ts', ' M eval/harness/batch.py', ' M src/changed.ts', '?? "src/new/Zon\\"s\\303\\251.md"', '?? Zones2.txt', 'R  old.txt -> new.txt'],
        )
        self.assertEqual(batch.build_of(tree / "eval"), {"commit": head, "dirty": True, "changes": 6, "changes_sha256": changes_digest({**moved, b"?? " + os.fsencode('src/new/Zon"sé.md'): b"A\n"})})

    def test_the_files_of_looper_are_not_changes_of_the_build(self):
        tree = work_tree("t031-tree-", {"eval/harness/batch.py": "print(1)\n"})
        self.addCleanup(shutil.rmtree, tree, ignore_errors=True)
        looper = {"to-do.json": "[]\n", "to-do.schema.json": "{}\n", "to-do.json.context/work-00-session-1/backlog.json": "[]\n"}
        for name, content in looper.items():
            (tree / name).parent.mkdir(parents=True, exist_ok=True)
            (tree / name).write_text(content, encoding="utf-8")
        head = batch.git_head(tree)
        self.assertEqual(status_of(tree), ["?? to-do.json", "?? to-do.json.context/work-00-session-1/backlog.json", "?? to-do.schema.json"])
        # A work tree of Looper with no change of the project is a tree with no change.
        clean = {"commit": head, "dirty": False, "changes": 0, "changes_sha256": None}
        self.assertEqual((batch.build_of(tree / "eval"), batch.build_record(tree / "eval")), (clean, {"source": "tree", **clean}))
        # With a change of the project, the files of Looper add nothing to the count and nothing to the digest.
        (tree / "Zones.txt").write_text("a new file\n", encoding="utf-8")
        zones = {b"?? Zones.txt": b"a new file\n"}
        changed = {"commit": head, "dirty": True, "changes": 1, "changes_sha256": changes_digest(zones)}
        self.assertEqual(batch.build_of(tree / "eval"), changed)
        # Other bytes in a file of Looper, and one more file of Looper, give the same record.
        more = {**looper, "to-do.json.context/work-00-session-1/task.json": "{}\n"}
        for name in more:
            (tree / name).parent.mkdir(parents=True, exist_ok=True)
            (tree / name).write_text("[{}]\n", encoding="utf-8")
        self.assertEqual(batch.build_of(tree / "eval"), changed)
        # The rule holds for the three names at the root of the work tree only. A file of the project with such a name
        # below another directory is a change, and so is a file whose name starts with such a name.
        (tree / "eval" / "to-do.json").write_text("[]\n", encoding="utf-8")
        (tree / "to-do.json.bak").write_text("[]\n", encoding="utf-8")
        project = {**zones, b"?? eval/to-do.json": b"[]\n", b"?? to-do.json.bak": b"[]\n"}
        self.assertEqual(batch.build_of(tree / "eval"), {**changed, "changes": 3, "changes_sha256": changes_digest(project)})

    def test_an_output_directory_that_is_new_or_empty_is_accepted_and_one_that_holds_files_is_refused(self):
        root = Path(tempfile.mkdtemp(prefix="t031-output-"))
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        new, empty, a_file = root / "new", root / "empty", root / "a-file"
        empty.mkdir()
        a_file.write_text("text\n", encoding="utf-8")
        self.assertEqual((batch.prepare_output(new), new.is_dir()), (new, True))
        self.assertEqual(batch.prepare_output(empty), empty)
        with self.assertRaisesRegex(ValueError, f"{new} holds no {batch.RUN_FILE}. A batch that resumes needs the record of its earlier part."):
            batch.prepare_output(new, resume=True)
        for name in (batch.RUN_FILE, batch.TASKS_FILE, batch.BUDGET_FILE):
            (new / name).write_text("{}\n", encoding="utf-8")
        self.assertEqual(batch.prepare_output(new, resume=True), new)
        (empty / batch.RUN_FILE).write_text("{}\n", encoding="utf-8")
        for path in (a_file, empty):
            with self.subTest(path=path.name), self.assertRaisesRegex(ValueError, f"{path} holds files. Give a new directory for each batch, or pass --resume."):
                batch.prepare_output(path)

    def test_an_identifier_that_is_not_a_file_name_is_refused(self):
        for task_id in ("", ".", "..", ".hidden", "a/b", "a\\b", "a\x00b"):
            with self.assertRaises(ValueError, msg=repr(task_id)):
                batch.file_name(task_id)
        self.assertEqual(batch.file_name("draco:d-0"), "draco:d-0")


class BenchCase(unittest.TestCase):
    """ A dataset, a stand-in of the API and an output directory for each test. """

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="t031-bench-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        BatchWatchdog().install(self)
        self.manifest, self.cache = None, None
        self.stub = None

    def dataset(self, draco, researchrubrics=(), **members):
        self.manifest, self.cache = dataset_of(self.root / "data", draco, researchrubrics, **members)

    def api(self, **members) -> ApiStub:
        if self.stub is not None:
            self.stub.close()
        self.stub = ApiStub(**members)
        self.addCleanup(self.stub.close)
        return self.stub

    def output(self) -> Path:
        return self.root / "out" / uuid.uuid4().hex[:8]

    def options(self, **members) -> runner.HttpOptions:
        base = {
            "api": self.stub.origin,
            "output": self.output(),
            "retrieval": RETRIEVAL,
            "manifest": self.manifest,
            "cache": self.cache,
            "build": "test-build",
            "request_attempts": 1,
            "poll_interval_seconds": 0.02,
        }
        base.update(members)
        return runner.HttpOptions(**base)

    def run_batch(self, judge=None, sleep=time.sleep, clock=time.monotonic, **members):
        """ Runs one batch with the printed summary out of the way. The result is the summary, the results and the output. """
        output = members.get("output")
        client = members.pop("client", None)
        options = self.options(**members)
        with contextlib.redirect_stdout(io.StringIO()):
            summary = runner.http_batch(options, judge=judge, client=client, sleep=sleep, clock=clock)
        return summary, json.loads((options.output / batch.TASKS_FILE).read_text(encoding="utf-8")), options.output

    def assertUnfinished(self, summary, expected):
        self.assertEqual([(entry["task"], entry["stage"], entry["status"], entry["reason"]) for entry in summary["unfinished"]], expected)
        self.assertEqual(summary["ok"], not expected)


class HttpBatchTests(BenchCase):
    def setUp(self):
        super().setUp()
        self.dataset(["first question", "second question"], ["third question"])
        self.api(delay=0.06)

    def test_each_task_becomes_one_run_with_its_prompt_only_a_key_and_the_limits_of_the_run(self):
        with mock.patch.object(batch, "admit", wraps=batch.admit) as admitted:
            summary, results, output = self.run_batch()
        # Each reservation of the research stage names its task: the benchmark and the identifier of the task.
        self.assertEqual(sorted(call.args[3] for call in admitted.call_args_list), ["draco:d-0", "draco:d-1", "researchrubrics:r-0"])
        limits = {"type": "massively_parallel", "reportWriterMode": "default", "maxCostUsd": 0.35, "maxWallClockMs": 60000}
        self.assertEqual(
            sorted(self.stub.creates(), key=lambda body: body["topic"]),
            [
                {"topic": topic, "depth": "quick", "optimizeFor": "balanced", "harness": limits}
                for topic in ("first question", "second question", "third question")
            ],
        )
        # The body of a create request has the prompt and the settings of the batch. It has no criterion, no identifier
        # and no row of the dataset.
        for body in self.stub.creates():
            self.assertEqual(sorted(body), ["depth", "harness", "optimizeFor", "topic"])
            self.assertEqual(sorted(body["harness"]), ["maxCostUsd", "maxWallClockMs", "reportWriterMode", "type"])
        batch_id = json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))["batch_id"]
        # The key names the batch and the position of the task. It has no member of the dataset. The tasks start at the
        # same time, so the order of the create requests is not the order of the manifest.
        self.assertEqual(dict(zip(self.stub.keys(), self.stub.creates())), {f"bench-{batch_id}-{position:02d}": {"topic": topic, "depth": "quick", "optimizeFor": "balanced", "harness": limits} for position, topic in enumerate(("first question", "second question", "third question"))})
        self.assertEqual([result["status"] for result in results], ["completed"] * 3)
        self.assertUnfinished(summary, [])
        for result in results:
            report = output / result["report"]
            self.assertEqual(result["report"], f"reports/{result['benchmark']}/{result['id']}.md")
            self.assertEqual(report.read_text(encoding="utf-8"), REPORT.format(topic=result["request"]["topic"]))
            sidecar = json.loads(report.with_suffix(".usage.json").read_text(encoding="utf-8"))
            self.assertEqual((sidecar["run_id"], sidecar["run_status"], sidecar["verification_status"]), (result["run_id"], "completed", "verified"))
            self.assertEqual((sidecar["usage"]["estimatedCostUsd"], sidecar["usage"]["pendingReservationCostUsd"]), (0.0125, 0.0005))
            self.assertEqual((sidecar["timings"]["researching"], sidecar["coverage"]["covered"]), (900, 3))
            self.assertEqual((sidecar["idempotency_key"], sidecar["request"]), (result["idempotency_key"], result["request"]))
            self.assertGreater(sidecar["latency_seconds"]["first_finding"], 0)
            self.assertEqual(sidecar["latency_seconds"]["first_finding_event"], 0.036)
            # The total is the time of the task in the runner. It contains the time of the first finding.
            self.assertGreaterEqual(sidecar["latency_seconds"]["total"], sidecar["latency_seconds"]["first_finding"])
            self.assertEqual(sidecar["latency_seconds"]["total"], result["seconds"])
            lines = [json.loads(line) for line in report.with_suffix(".progress.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual([line["type"] for line in lines if "event" in line], ["run.started", "run.phase", "finding.upserted", "report.completed", "run.terminal"])
            statuses = [line["status"] for line in lines if "status" in line]
            self.assertEqual((statuses[0], statuses[-1]), ("queued", "completed"))
            self.assertTrue(all(first["at_seconds"] <= second["at_seconds"] for first, second in zip(lines, lines[1:])))
            self.assertGreater(result["seconds"], 0)
            self.assertIsNotNone(result["first_finding_seconds"])
        latency = summary["research"]["latency_seconds"]
        self.assertEqual((latency["count"], summary["research"]["first_finding_seconds"]["count"]), (3, 3))

    def test_a_report_that_cites_a_leaked_page_states_the_page_in_its_result_and_in_the_summary(self):
        leaked = "https://github.com/steel-dev/atlas/blob/main/evals/reports/gpt-5.5/097-finance.md"
        with mock.patch.object(batch, "leaked_links_of", side_effect=lambda text: [leaked] if "first question" in text else []):
            summary, results, output = self.run_batch()
        tasks = json.loads((output / batch.TASKS_FILE).read_text(encoding="utf-8"))
        self.assertEqual([result["leaked_links"] for result in tasks], [[leaked], [], []])
        self.assertEqual(summary["leaked_links"], {"reports_checked": 3, "cited": {"draco:d-0": [leaked]}})
        self.assertIn("Leaked pages: 1 of 3 reports cite a page that holds an answer to its task.", batch.summary_lines(summary))

    def test_the_research_spend_is_the_charge_that_the_api_states(self):
        summary, results, output = self.run_batch()
        self.assertEqual([result["spend"] for result in results], [FAST_USAGE] * 3)
        spend = summary["research"]["spend"]
        self.assertEqual((spend["known_usd"], spend["unknown_usd"], spend["tasks_without_a_known_spend"], spend["total_usd"]), (0.0375, 0.0015, 0, 0.039))
        stored = json.loads((output / batch.BUDGET_FILE).read_text(encoding="utf-8"))
        self.assertEqual((stored["limit_usd"], stored["spent_usd"], stored["available_usd"], stored["reserved_usd"]), (6.0, 0.039, 5.961, 0.0))

    def test_the_uncertain_charge_that_the_api_states_is_a_part_of_the_spend_that_is_not_known(self):
        # A call of the first run reached its provider and stated no charge. The API states that charge as `uncertainCostUsd`.
        self.api(delay=0.06, spend={"first question": (0.0125, 0.0005, 0.002)})
        summary, results, output = self.run_batch()
        spend = {result["request"]["topic"]: result["spend"] for result in results}
        self.assertEqual(spend["first question"], {"known_usd": 0.0125, "unknown_usd": 0.0025, "reservation_usd": 0.35})
        self.assertEqual([spend[topic] for topic in ("second question", "third question")], [FAST_USAGE] * 2)
        usage = json.loads((output / "reports" / "draco" / "d-0.usage.json").read_text(encoding="utf-8"))["usage"]
        self.assertEqual((usage["estimatedCostUsd"], usage["uncertainCostUsd"], usage["pendingReservationCostUsd"]), (0.0125, 0.002, 0.0005))
        spend = summary["research"]["spend"]
        self.assertEqual((spend["known_usd"], spend["unknown_usd"], spend["tasks_without_a_known_spend"], spend["total_usd"]), (0.0375, 0.0035, 0, 0.041))

    def test_a_run_without_usage_keeps_its_reservation_charged_and_the_spend_is_not_known(self):
        # The API of the build of 2026-12-01 states no `usage`. The runner then charges the reservation of each run.
        self.api(usage=False, delay=0.05)
        summary, results, output = self.run_batch()
        unknown = {"known_usd": None, "unknown_usd": 0.35, "reservation_usd": 0.35}
        self.assertEqual([result["spend"] for result in results], [unknown] * 3)
        spend = summary["research"]["spend"]
        self.assertEqual((spend["known_usd"], spend["unknown_usd"], spend["tasks_without_a_known_spend"], spend["total_usd"]), (0.0, 1.05, 3, 1.05))
        self.assertIsNone(json.loads((output / "reports" / "draco" / "d-0.usage.json").read_text(encoding="utf-8"))["usage"])
        stored = json.loads((output / batch.BUDGET_FILE).read_text(encoding="utf-8"))
        self.assertEqual((stored["known_usd"], stored["unknown_usd"], stored["available_usd"]), (0.0, 1.05, 4.95))
        self.assertIn("0.000000 USD known, 1.050000 USD not known", "\n".join(batch.summary_lines(summary)))

    def test_the_batch_admits_no_task_when_the_budget_that_is_left_cannot_cover_a_run(self):
        # One run charges 0.013 USD. After it, 0.347 USD is left, and no run is in flight.
        summary, results, output = self.run_batch(budget_usd=0.36)
        self.assertEqual(len(self.stub.creates()), 1)
        admitted = [result for result in results if result["status"] != "not_admitted"]
        refused = [result for result in results if result["status"] == "not_admitted"]
        self.assertEqual([result["status"] for result in admitted], ["completed"])
        self.assertEqual([(result["reason"], result["spend"], result["report"]) for result in refused], [("budget", None, None)] * 2)
        self.assertIn("available budget (0.347000 USD) is below the 0.350000 USD that one run reserves, and no run is in flight.", refused[0]["detail"])
        self.assertUnfinished(summary, [(f"{result['benchmark']}:{result['id']}", "research", "not_admitted", "budget") for result in refused])
        stored = json.loads((output / batch.BUDGET_FILE).read_text(encoding="utf-8"))
        self.assertEqual((stored["spent_usd"], stored["available_usd"], stored["reserved_usd"]), (0.013, 0.347, 0.0))

    def test_a_task_waits_for_the_budget_that_a_run_in_flight_holds_and_is_not_refused(self):
        # Each run reserves 0.35 USD of the 0.50 USD of the batch. A second task can start only after the first run
        # ends and states its charge.
        self.api(delay=0.3)
        summary, results, output = self.run_batch(budget_usd=0.5, concurrency=3)
        self.assertEqual(len(self.stub.creates()), 3)
        self.assertEqual([result["status"] for result in results], ["completed"] * 3)
        # Two tasks waited, and the last one waited for two runs. The wait is not a part of the latency of a run.
        waits = [result["budget_wait_seconds"] for result in results]
        self.assertGreater(max(waits), 0.5)
        self.assertLess(max(result["seconds"] for result in results), max(waits))
        stored = json.loads((output / batch.BUDGET_FILE).read_text(encoding="utf-8"))
        self.assertEqual((stored["spent_usd"], stored["available_usd"], stored["reserved_usd"]), (0.039, 0.461, 0.0))
        self.assertUnfinished(summary, [])

    def test_the_budget_that_a_run_releases_admits_the_next_task_and_the_last_task_is_not_admitted(self):
        self.dataset(["a", "b", "c", "d", "e"])
        summary, results, _ = self.run_batch(budget_usd=0.4, concurrency=1)
        # Each run charges 0.013 USD. After three runs 0.361 USD is left, and after four runs 0.348 USD is left.
        self.assertEqual(len(self.stub.creates()), 4)
        self.assertEqual([result["status"] for result in results], ["completed"] * 4 + ["not_admitted"])
        self.assertEqual(results[4]["reason"], "budget")
        self.assertUnfinished(summary, [("draco:d-4", "research", "not_admitted", "budget")])

    def test_a_run_at_the_time_limit_of_the_runner_is_cancelled_before_the_summary_exists(self):
        self.dataset(["slow", "first question"])
        output = self.output()
        self.stub.watch = output / batch.SUMMARY_FILE
        summary, results, output = self.run_batch(output=output, timeout_seconds=0.2, concurrency=1)
        slow, other = results
        self.assertEqual((slow["status"], slow["reason"], slow["stop_confirmed"], slow["report"]), ("timed_out", "timeout", True, None))
        self.assertIn("cancelled the run at its time limit", slow["detail"])
        self.assertEqual((self.stub.run(slow["run_id"])["status"], len(self.stub.cancels), self.stub.cancels[0]["watch_exists"]), ("cancelled", 1, False))
        self.assertEqual(slow["spend"], {"known_usd": 0.003, "unknown_usd": 0.002, "reservation_usd": 0.35})
        self.assertEqual(other["status"], "completed")
        self.assertUnfinished(summary, [("draco:d-0", "research", "timed_out", "timeout")])
        self.assertIn("1 timed out", "\n".join(batch.summary_lines(summary)))
        sidecar = json.loads((output / "reports" / "draco" / "d-0.usage.json").read_text(encoding="utf-8"))
        self.assertEqual((sidecar["run_status"], sidecar["stop"]["confirmed"], sidecar["stop"]["requested"]), ("cancelled", True, True))

    def test_an_interrupt_to_the_main_thread_stops_each_run_in_flight_and_the_batch_states_what_ended(self):
        # The interrupt comes to the main thread while it waits for the tasks. That is the path of Ctrl-C.
        self.dataset(["slow", "slow", "first question"])

        def interrupt(signum, frame):
            raise KeyboardInterrupt

        disarmed = threading.Event()

        def interrupt_later():
            # The interrupt comes after two runs are in flight, and after each task reached its observation loop.
            deadline = time.monotonic() + 60
            while len(self.stub.creates()) < 2 and time.monotonic() < deadline and not disarmed.is_set():
                time.sleep(0.01)
            if disarmed.wait(0.1):
                return
            os.kill(os.getpid(), signal.SIGALRM)

        previous = signal.signal(signal.SIGALRM, interrupt)
        armed = threading.Thread(target=interrupt_later, daemon=True)
        armed.start()
        try:
            summary, results, _ = self.run_batch(concurrency=2)
        finally:
            # The thread is done before the earlier handler of the signal is back.
            disarmed.set()
            armed.join(60)
            signal.signal(signal.SIGALRM, previous)
        self.assertEqual(len(self.stub.creates()), 2)
        self.assertEqual(sorted((result["status"], result["reason"]) for result in results), [("cancelled", "interrupted")] * 2 + [("not_admitted", "interrupted")])
        self.assertTrue(all(self.stub.run(result["run_id"])["status"] == "cancelled" for result in results[:2]))
        self.assertTrue(all(result["spend"] == {"known_usd": 0.003, "unknown_usd": 0.002, "reservation_usd": 0.35} for result in results[:2]))
        self.assertEqual(sorted(result["run_id"] for result in results[:2]), ["run_0001", "run_0002"])
        self.assertNotIn("run_id", results[2])
        self.assertUnfinished(summary, [("draco:d-0", "research", "cancelled", "interrupted"), ("draco:d-1", "research", "cancelled", "interrupted"), ("draco:d-2", "research", "not_admitted", "interrupted")])
        # No reservation is in flight, and the grading stage did not run.
        self.assertEqual((summary["budget"]["known_usd"], summary["budget"]["unknown_usd"], summary["budget"]["reserved_usd"], summary["research"]["spend"]["tasks_without_a_result"], summary["grading"]["requested"]), (0.006, 0.004, 0.0, 0, False))

    def test_an_interrupt_in_a_task_stops_its_run_and_no_other_run_stays_in_flight(self):
        # The interrupt comes to the second task, in the thread of that task. The main thread waits then for the first
        # task. So only the stop of the batch in the task of the interrupt ends the other two runs.
        self.dataset(["slow", "slow", "slow"])
        real_sleep, real_research = time.sleep, runner.research_task
        positions, raised = {}, []

        def research(client, entry, position, *arguments, **keywords):
            positions[threading.get_ident()] = position
            return real_research(client, entry, position, *arguments, **keywords)

        def sleep(seconds):
            real_sleep(seconds)
            if not raised and len(self.stub.creates()) == 3 and positions.get(threading.get_ident()) == 1:
                raised.append(seconds)
                raise KeyboardInterrupt

        with mock.patch.object(runner, "research_task", research):
            summary, results, _ = self.run_batch(sleep=sleep, concurrency=3)
        self.assertEqual(len(raised), 1)
        self.assertTrue(all(self.stub.run(f"run_{number:04d}")["status"] == "cancelled" for number in (1, 2, 3)))
        self.assertEqual(sorted((result["status"], result.get("run_id") is None) for result in results), [("cancelled", False)] * 2 + [("failed", True)])
        self.assertEqual({result["reason"] for result in results}, {"interrupted"})
        # The cancel of each other run comes right after the interrupt. Without the stop of the batch in the task of
        # the interrupt, they come when the watchdog of the test stops the batch, 30 seconds later.
        self.assertLess(max(cancel["at"] for cancel in self.stub.cancels) - min(cancel["at"] for cancel in self.stub.cancels), 15)
        # The task of the interrupt has no result. The budget charges its reservation, and the summary states that.
        self.assertEqual((summary["research"]["spend"]["known_usd"], summary["research"]["spend"]["unknown_usd"], summary["research"]["spend"]["tasks_without_a_result"]), (0.006, 0.004, 1))
        self.assertEqual((summary["budget"]["known_usd"], summary["budget"]["unknown_usd"], summary["budget"]["reserved_usd"]), (0.006, 0.354, 0.0))
        self.assertIn("1 tasks ended without a result.", "\n".join(batch.summary_lines(summary)))
        self.assertEqual(len(summary["unfinished"]), 3)

    def test_a_task_that_waits_for_the_budget_ends_at_the_interrupt_while_a_run_is_in_flight(self):
        # Either task can be the first that the budget admits. Its run stays in flight, and the other task waits.
        self.dataset(["slow", "slow"])
        output = self.output()
        held, reading, disarmed = threading.Event(), threading.Event(), threading.Event()

        class Held(Client):
            # The second read gets its answer only when the test lets it go. It is a read of the run in flight.
            reads = 0

            def get_run(self, run_id):
                Held.reads += 1
                if Held.reads == 2:
                    reading.set()
                    held.wait(30)
                return super().get_run(run_id)

        def let_go():
            # The result of the task that waits must be in its file while the run is still in flight.
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not (output / batch.TASKS_FILE).is_file():
                time.sleep(0.01)
            written.append((output / batch.TASKS_FILE).is_file())
            held.set()

        def interrupt(signum, frame):
            raise KeyboardInterrupt

        def interrupt_later():
            reading.wait(30)
            # The other task had the time to wait for the budget.
            if disarmed.wait(0.1):
                return
            os.kill(os.getpid(), signal.SIGALRM)

        written = []
        previous = signal.signal(signal.SIGALRM, interrupt)
        letting = threading.Thread(target=let_go, daemon=True)
        armed = threading.Thread(target=interrupt_later, daemon=True)
        letting.start()
        armed.start()
        try:
            # One run at a time fits in the budget.
            summary, results, _ = self.run_batch(client=Held(self.stub.origin), budget_usd=0.35, concurrency=2, output=output)
        finally:
            # The thread is done before the earlier handler of the signal is back.
            disarmed.set()
            held.set()
            armed.join(60)
            letting.join(60)
            signal.signal(signal.SIGALRM, previous)
        self.assertEqual(written, [True])
        self.assertEqual(sorted((result["status"], result["reason"]) for result in results), [("cancelled", "interrupted"), ("not_admitted", "interrupted")])
        self.assertEqual((summary["budget"]["known_usd"], summary["budget"]["reserved_usd"]), (0.003, 0.0))

    def test_a_defect_of_the_runner_stops_its_run_and_the_batch_admits_no_other_task(self):
        self.dataset(["first question", "second question"])

        def broken(run_id):
            raise RuntimeError("defect of the runner")

        client = Client(self.stub.origin, attempts=1)
        client.get_run = broken
        summary, results, _ = self.run_batch(client=client, concurrency=1)
        first, second = results
        self.assertEqual((first["status"], first["reason"], first["stop_confirmed"], first["run_id"]), ("failed", "runner_error", False, "run_0001"))
        self.assertIn("RuntimeError: defect of the runner. The runner did not confirm the end of the run: RuntimeError: defect of the runner", first["detail"])
        # The cancel reached the API before the runner gave up.
        self.assertEqual(self.stub.run("run_0001")["status"], "cancelled")
        self.assertEqual(first["spend"], {"known_usd": None, "unknown_usd": 0.35, "reservation_usd": 0.35})
        self.assertEqual((second["status"], second["reason"], second["spend"]), ("not_admitted", "runner_error", None))
        self.assertEqual(len(self.stub.creates()), 1)
        self.assertUnfinished(summary, [("draco:d-0", "research", "failed", "runner_error"), ("draco:d-1", "research", "not_admitted", "runner_error")])

    def test_a_run_that_the_api_does_not_answer_is_stopped_on_a_best_effort_and_reported_as_unfinished(self):
        self.api(delay=3600, drop_reads={"first question"})
        self.dataset(["first question", "second question"])
        summary, results, output = self.run_batch(concurrency=1)
        lost, other = results
        self.assertEqual((lost["status"], lost["reason"], lost["stop_confirmed"]), ("failed", "unreachable", False))
        self.assertIn("did not confirm the terminal status", lost["detail"])
        # The charge of the run is not known, so the whole reservation stays charged.
        self.assertEqual(lost["spend"], {"known_usd": None, "unknown_usd": 0.35, "reservation_usd": 0.35})
        self.assertEqual((lost["run_status"], lost["report"]), (None, None))
        sidecar = json.loads((output / "reports" / "draco" / "d-0.usage.json").read_text(encoding="utf-8"))
        self.assertEqual((sidecar["run_status"], sidecar["usage"], sidecar["stop"]["requested"], sidecar["stop"]["confirmed"], sidecar["ended_at"]), (None, None, False, False, None))
        # The run stays in flight on the API, within the limits of its run.
        self.assertNotIn(self.stub.run(lost["run_id"])["status"], ("completed", "partial", "failed", "cancelled"))
        self.assertEqual((other["status"], other["reason"]), ("not_admitted", "api_unreachable"))
        self.assertUnfinished(summary, [("draco:d-0", "research", "failed", "unreachable"), ("draco:d-1", "research", "not_admitted", "api_unreachable")])

    def test_three_observations_in_a_row_without_an_answer_stop_the_run_and_two_do_not(self):
        self.dataset(["first question", "second question"])
        self.api(fail_reads={"first question": 2})
        summary, results, output = self.run_batch(concurrency=1)
        # The run continues after two observations that failed.
        self.assertEqual([(result["status"], result["reason"]) for result in results], [("completed", None), ("completed", None)])
        self.assertUnfinished(summary, [])
        # The progress of the run states each observation that failed, with the problem of the API.
        failed = "HTTP 500 https://durable-researcher.local/problems/internal_error: The API is not ready."
        lines = [json.loads(line) for line in (output / "reports" / "draco" / "d-0.progress.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([line.get("error") for line in lines if "error" in line], [failed] * 2)
        self.api(fail_reads={"first question": 3})
        summary, results, output = self.run_batch(concurrency=1)
        self.assertEqual([(result["status"], result["reason"]) for result in results], [("failed", "unreachable"), ("not_admitted", "api_unreachable")])
        self.assertEqual(results[0]["detail"], "The API gave no answer to 3 observations in a row. The runner asked to cancel the run.")
        self.assertEqual((results[0]["stop_confirmed"], self.stub.run(results[0]["run_id"])["status"]), (True, "cancelled"))

    def test_two_observations_without_an_answer_after_one_that_answered_do_not_stop_the_run(self):
        class Gapped(Client):
            # The second and the third reads of each run get no answer. One read answered before them.
            def __init__(self, origin):
                super().__init__(origin)
                self.reads = {}

            def get_run(self, run_id):
                self.reads[run_id] = self.reads.get(run_id, 0) + 1
                if self.reads[run_id] in (2, 3):
                    raise ApiTransportError("The API gave no answer to the read.")
                return super().get_run(run_id)

        summary, results, output = self.run_batch(client=Gapped(self.stub.origin))
        # The count of the observations without an answer starts again at each observation that answered.
        self.assertEqual([(result["status"], result["reason"]) for result in results], [("completed", None)] * 3)
        self.assertUnfinished(summary, [])
        lines = [json.loads(line) for line in (output / "reports" / "draco" / "d-0.progress.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([line.get("error") for line in lines if "error" in line], ["The API gave no answer to the read."] * 2)

    def test_the_runner_waits_after_an_observation_that_failed(self):
        self.dataset(["first question"])
        self.api(fail_reads={"first question": 2})
        events, real_sleep = [], time.sleep

        class Noted(Client):
            # Each observation that failed, in its order with the waits of the runner.
            def get_run(self, run_id):
                try:
                    return super().get_run(run_id)
                except ApiProblem:
                    events.append("failed")
                    raise

        def sleep(seconds):
            events.append("wait")
            real_sleep(seconds)

        summary, results, _ = self.run_batch(client=Noted(self.stub.origin), sleep=sleep)
        self.assertEqual([(result["status"], result["reason"]) for result in results], [("completed", None)])
        # The runner waits after an observation that failed, so it does not ask the API again at once.
        self.assertEqual([events[index + 1] for index, event in enumerate(events) if event == "failed"], ["wait", "wait"])

    def test_an_answer_that_states_no_identifier_of_a_run_fails_its_task_and_stops_the_batch(self):
        for topic in ("no-id", "number-id"):
            with self.subTest(topic=topic):
                self.api(delay=0.05)
                self.dataset([topic, "first question"])
                summary, results, _ = self.run_batch(concurrency=1)
                lost, other = results
                # A run can exist, so its reservation stays charged as unknown. The runner reads nothing of that run.
                self.assertEqual((lost["status"], lost["reason"], lost["run_id"], lost["report"]), ("failed", "no_run_id", None, None))
                self.assertEqual(lost["detail"], "The API answered the create request with no identifier of a run.")
                self.assertEqual(lost["spend"], {"known_usd": None, "unknown_usd": 0.35, "reservation_usd": 0.35})
                self.assertEqual((other["status"], other["reason"], other["detail"]), ("not_admitted", "api_error", "The API answered a create request with no identifier of a run."))
                self.assertEqual(len(self.stub.creates()), 1)
                self.assertEqual(sum(f"{RUNS}/run_" in path for _, path, *_ in self.stub.requests), 0)
                self.assertEqual((summary["budget"]["unknown_usd"], summary["budget"]["reserved_usd"]), (0.35, 0.0))
                self.assertUnfinished(summary, [("draco:d-0", "research", "failed", "no_run_id"), ("draco:d-1", "research", "not_admitted", "api_error")])

    def test_a_run_that_the_api_no_longer_has_is_cancelled_as_deleted_and_nothing_is_asked_after_it(self):
        self.dataset(["vanish", "first question"])
        summary, results, output = self.run_batch(concurrency=1)
        gone, other = results
        self.assertEqual((gone["status"], gone["reason"], gone["report"], gone["run_status"], gone["stop_confirmed"]), ("cancelled", "deleted", None, "cancelled", None))
        self.assertEqual(gone["detail"], "The API stated that it has no such run.")
        self.assertEqual(gone["spend"], {"known_usd": None, "unknown_usd": 0.35, "reservation_usd": 0.35})
        self.assertEqual(other["status"], "completed")
        lines = [json.loads(line) for line in (output / "reports" / "draco" / "d-0.progress.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([(line.get("status"), line.get("error")) for line in lines], [("queued", None), (None, f"The API has no run {gone['run_id']}.")])
        # The read that stated that the API has no run is the only request for that run: no cancel, and no report.
        self.assertEqual(sum(f"{RUNS}/{gone['run_id']}" in path for _, path, *_ in self.stub.requests), 1)
        self.assertFalse((output / "reports" / "draco" / "d-0.md").exists())
        self.assertUnfinished(summary, [("draco:d-0", "research", "cancelled", "deleted")])

    def test_the_first_finding_of_a_run_is_the_first_of_its_two_findings(self):
        self.api(delay=0.1, findings=2)
        summary, results, output = self.run_batch()
        self.assertUnfinished(summary, [])
        for result in results:
            report = output / result["report"]
            sidecar = json.loads(report.with_suffix(".usage.json").read_text(encoding="utf-8"))
            # The API states the time of each event from the creation of the run. The first finding is at 0.05 seconds.
            self.assertEqual((sidecar["latency_seconds"]["first_finding_event"], result["first_finding_event_seconds"]), (0.05, 0.05))
            # The runner states the first finding in its own time. It comes after the create request.
            self.assertGreater(sidecar["latency_seconds"]["first_finding"], sidecar["latency_seconds"]["create"])
            self.assertEqual(result["first_finding_seconds"], sidecar["latency_seconds"]["first_finding"])
            lines = [json.loads(line) for line in report.with_suffix(".progress.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual([line["type"] for line in lines if "event" in line][2:5], ["finding.upserted", "finding.upserted", "report.completed"])
            # The last observation of the run states its two findings.
            self.assertEqual([line["findings"] for line in lines if "status" in line][-1], 2)

    def test_each_duration_of_a_task_has_three_decimals(self):
        # The clock of the test moves by `step` at each call. With one task in the batch, the first calls of the clock
        # are known. The task starts at call 0, its create request ends at call 1, and the first observation is at
        # call 2 when it fails, or at call 3 when the API answers.
        step = 0.1234569

        def three(calls):
            return round(calls * step, 3)

        refused = "HTTP 500 https://durable-researcher.local/problems/internal_error: The API is not ready."
        # The prompt of the task, the stand-in, the options of the batch, and the second line of the progress. The time
        # limit of the batch is apart from the clock of the test, except for the run that must reach it.
        apart = {"timeout_seconds": 1000}
        cases = [
            ("first question", dict(delay=0.2), apart, (three(3), None)),
            ("flaky", dict(delay=0.2, fail_reads={"flaky": 1}), apart, (three(2), refused)),
            ("slow", dict(delay=3600), {"timeout_seconds": 0.1}, (three(3), None)),
            ("vanish", dict(delay=0.2), apart, (three(2), "The API has no run run_0001.")),
        ]
        for topic, stub, options, second in cases:
            with self.subTest(topic=topic):
                self.dataset([topic])
                self.api(**stub)
                calls = itertools.count()
                _, results, output = self.run_batch(clock=lambda: next(calls) * step, sleep=lambda seconds: None, **options)
                result = results[0]
                report = output / "reports" / "draco" / "d-0"
                sidecar = json.loads(report.with_suffix(".usage.json").read_text(encoding="utf-8"))
                lines = [json.loads(line) for line in report.with_suffix(".progress.jsonl").read_text(encoding="utf-8").splitlines()]
                # The first line of the progress is the snapshot of the create request.
                self.assertEqual((lines[0]["status"], lines[0]["at_seconds"], sidecar["latency_seconds"]["create"]), ("queued", three(1), three(1)))
                self.assertEqual((lines[1]["at_seconds"], lines[1].get("error")), second)
                self.assertEqual(sidecar["latency_seconds"]["total"], result["seconds"])
                if topic == "first question":
                    self.assertEqual((result["status"], result["first_finding_seconds"] > three(1), result["first_finding_seconds"] == sidecar["latency_seconds"]["first_finding"]), ("completed", True, True))
                if topic == "slow":
                    # The time limit of the runner ends the run at its first observation. The stop takes one call.
                    self.assertEqual((result["status"], result["reason"], sidecar["stop"]["confirmed"], sidecar["stop"]["seconds"]), ("timed_out", "timeout", True, three(1)))
                # Each duration that the runner states has three decimals.
                durations = [result["seconds"], result["first_finding_seconds"], *sidecar["latency_seconds"].values(), *(line["at_seconds"] for line in lines)]
                if sidecar["stop"] is not None:
                    durations.append(sidecar["stop"]["seconds"])
                self.assertTrue(all(value == round(value, 3) for value in durations if value is not None), durations)

    def test_the_time_limit_of_the_runner_ends_a_run_when_the_elapsed_time_equals_the_limit(self):
        # A clock that moves by one eighth of a second. That number is exact in the memory of the computer. The fourth
        # call of the clock is the first look at the limit after an observation.
        self.dataset(["slow"])
        self.api(delay=3600)
        calls = itertools.count()
        summary, results, output = self.run_batch(clock=lambda: next(calls) * 0.125, sleep=lambda seconds: None, timeout_seconds=0.5)
        lines = [json.loads(line) for line in (output / "reports" / "draco" / "d-0.progress.jsonl").read_text(encoding="utf-8").splitlines()]
        # The task starts at call 0. Its first observation is at call 3. The look at the limit at call 4 is at half a
        # second, so the runner makes one observation only.
        self.assertEqual([(line["status"], line["at_seconds"]) for line in lines if "status" in line], [("queued", 0.125), ("queued", 0.375)])
        self.assertEqual((results[0]["status"], results[0]["reason"]), ("timed_out", "timeout"))
        self.assertUnfinished(summary, [("draco:d-0", "research", "timed_out", "timeout")])

    def test_a_problem_at_the_prompt_fails_its_task_and_the_other_tasks_run(self):
        self.dataset(["reject", "first question"])
        summary, results, _ = self.run_batch(concurrency=1)
        self.assertEqual([(result["status"], result["reason"]) for result in results], [("failed", "bad_request"), ("completed", None)])
        self.assertEqual(results[0]["detail"], "topic must have at most 4000 code points.")
        # The service made no run, so nothing is charged.
        self.assertEqual(results[0]["spend"], {"known_usd": 0.0, "unknown_usd": 0.0, "reservation_usd": 0.35})
        self.assertEqual(len(self.stub.creates()), 2)
        self.assertUnfinished(summary, [("draco:d-0", "research", "failed", "bad_request")])

    def test_a_problem_of_the_deployment_stops_the_batch_and_the_other_tasks_are_not_admitted(self):
        for topic, code in (("unavailable", "harness_unavailable"), ("bad-limit", "bad_request")):
            with self.subTest(topic=topic):
                self.api(delay=0.05)
                self.dataset([topic, "first question", "second question"])
                summary, results, _ = self.run_batch(concurrency=1)
                self.assertEqual([(result["status"], result["reason"]) for result in results], [("failed", code)] + [("not_admitted", "api_error")] * 2)
                self.assertIn(code, results[1]["detail"])
                self.assertEqual(len(self.stub.creates()), 1)
                self.assertEqual([result["spend"] for result in results][1:], [None, None])
                self.assertUnfinished(summary, [("draco:d-0", "research", "failed", code)] + [("draco:d-1", "research", "not_admitted", "api_error"), ("draco:d-2", "research", "not_admitted", "api_error")])

    def test_a_key_that_the_api_refuses_ends_the_batch_before_it_makes_a_run(self):
        self.dataset(["first question", "second question"])
        self.stub.key = "secret-key"
        output = self.output()
        with self.assertRaises(ValueError) as caught:
            self.run_batch(output=output)
        self.assertIn(f"The API at {self.stub.origin} refused a read before the batch: unauthorized: The API needs a key", str(caught.exception))
        self.assertEqual((len(self.stub.creates()), output.exists()), (0, False))
        # The harness that is not in a Git work tree needs the commit of the build. The directory of the test is
        # outside each work tree also when `TMPDIR` is inside the work tree of another repository.
        with outside_each_work_tree(self.root), mock.patch.object(batch, "EVAL", self.root), self.assertRaises(ValueError) as caught:
            self.run_batch(output=output, build=None)
        self.assertIn("is not a Git work tree. Give the commit of the build with --build.", str(caught.exception))
        self.assertFalse(output.exists())

    def test_the_batch_prints_the_path_of_its_output_directory_when_it_creates_it(self):
        output = self.output()
        with contextlib.redirect_stdout(io.StringIO()) as printed, self.assertRaises(ValueError):
            runner.http_batch(self.options(output=output, depth="standard"))
        self.assertEqual((printed.getvalue(), output.exists()), ("", False))
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            runner.http_batch(self.options(output=output))
        self.assertEqual(printed.getvalue().splitlines()[0], f"Output: {output}")

    def test_the_batch_gives_the_path_of_its_output_directory_to_the_output_at_once(self):
        class Output(io.StringIO):
            # A batch that runs for hours states its directory before its end, also when its output goes to a file.
            flushes = 0

            def flush(self):
                self.flushes += 1

        printed, output = Output(), self.output()
        with contextlib.redirect_stdout(printed):
            runner.http_batch(self.options(output=output))
        self.assertEqual(printed.getvalue().splitlines()[0], f"Output: {output}")
        self.assertEqual(printed.flushes, 1)

    def test_a_lost_answer_of_a_create_request_leaves_the_reservation_charged_as_unknown(self):
        self.dataset(["drop", "first question"])
        summary, results, _ = self.run_batch(concurrency=1)
        lost, other = results
        self.assertEqual((lost["status"], lost["reason"], lost["run_id"]), ("failed", "transport", None))
        self.assertIn(f"A run can exist with the idempotency key bench-", lost["detail"])
        self.assertEqual(lost["spend"], {"known_usd": None, "unknown_usd": 0.35, "reservation_usd": 0.35})
        self.assertEqual((other["status"], summary["budget"]["unknown_usd"]), ("completed", 0.3505))
        self.assertUnfinished(summary, [("draco:d-0", "research", "failed", "transport")])

    def test_a_problem_of_500_or_above_on_a_create_request_leaves_the_reservation_charged_as_unknown(self):
        # The service commits the run before it builds its answer. A problem of 500 or above can come after that
        # commit, so the run of the key of the request can exist.
        for topic, (code, status, detail) in sorted(CREATE_PROBLEMS.items()):
            with self.subTest(topic=topic):
                self.api(delay=0.05)
                self.dataset([topic])
                summary, results, output = self.run_batch(concurrency=1)
                lost = results[0]
                self.assertEqual((lost["status"], lost["reason"], lost["run_id"], lost["report"]), ("failed", code, None, None))
                # The charge of the run is not known, so the whole reservation stays charged.
                self.assertEqual(lost["spend"], {"known_usd": None, "unknown_usd": 0.35, "reservation_usd": 0.35})
                self.assertEqual(
                    (summary["budget"]["known_usd"], summary["budget"]["unknown_usd"], summary["budget"]["available_usd"], summary["budget"]["reserved_usd"]),
                    (0.0, 0.35, 5.65, 0.0),
                )
                # The result states that a run can exist with the key of the request.
                self.assertEqual(
                    lost["detail"],
                    f"The API gave a problem of HTTP {status} to the create request. A run can exist with the idempotency key {lost['idempotency_key']}: {code}: {detail}",
                )
                # The run exists on the API with the key of the request. The runner does not know its identifier, so
                # it reads nothing of that run.
                self.assertEqual(self.stub.keys(), [lost["idempotency_key"]])
                self.assertEqual(self.stub.run("run_0001")["status"], "queued")
                self.assertEqual(sum(f"{RUNS}/run_" in path for _, path, *_ in self.stub.requests), 0)
                self.assertFalse((output / "reports").exists())
                self.assertUnfinished(summary, [("draco:d-0", "research", "failed", code)])

    def test_a_problem_of_500_on_a_create_request_stops_the_batch_and_its_reservation_stays_charged(self):
        self.dataset(["create-error", "first question"])
        summary, results, _ = self.run_batch(concurrency=1)
        lost, other = results
        # `internal_error` is a problem of the deployment: the batch admits no other task. The reservation of the
        # failed task stays charged, and the run that can exist ends at the limits of the service.
        self.assertEqual((other["status"], other["reason"], other["spend"]), ("not_admitted", "api_error", None))
        self.assertEqual(other["detail"], "internal_error: Unexpected error")
        self.assertEqual((len(self.stub.creates()), summary["budget"]["unknown_usd"], summary["budget"]["available_usd"]), (1, 0.35, 5.65))
        self.assertUnfinished(summary, [("draco:d-0", "research", "failed", "internal_error"), ("draco:d-1", "research", "not_admitted", "api_error")])

    def test_a_limit_above_the_reservation_stops_the_run_and_the_batch(self):
        self.stub.enforced_cost = 0.5
        self.dataset(["first question", "second question"])
        summary, results, _ = self.run_batch(concurrency=1)
        first, second = results
        self.assertEqual((first["status"], first["reason"], first["stop_confirmed"]), ("failed", "limit_above_reservation", True))
        self.assertEqual(self.stub.run(first["run_id"])["status"], "cancelled")
        self.assertEqual((second["status"], second["reason"]), ("not_admitted", "api_error"))
        self.assertIn("enforces a limit of 0.5 USD for a run, above the 0.35 USD", second["detail"])
        self.assertEqual(len(self.stub.creates()), 1)

    def test_a_run_that_fails_has_no_report_and_its_status_is_apart_from_an_incomplete_grading(self):
        self.dataset(["fail", "first question"])
        summary, results, _ = self.run_batch()
        failed, completed = results
        self.assertEqual((failed["status"], failed["reason"], failed["report"]), ("failed", "low_expected_value", None))
        self.assertEqual(failed["detail"], "The run ended with the status failed.")
        self.assertEqual(failed["spend"], {"known_usd": 0.004, "unknown_usd": 0.0, "reservation_usd": 0.35})
        self.assertIsNone(failed["grading"])
        self.assertEqual(summary["research"]["failed"], 1)
        self.assertUnfinished(summary, [("draco:d-0", "research", "failed", "low_expected_value")])

    def test_a_report_that_is_not_fetched_is_unfinished_work(self):
        self.dataset(["report-error", "first question"])
        summary, results, output = self.run_batch(concurrency=1)
        lost, other = results
        self.assertEqual((lost["status"], lost["reason"], lost["run_status"], lost["report"]), ("failed", "report_not_fetched", "completed", None))
        self.assertIn("its report was not fetched", lost["detail"])
        self.assertFalse((output / "reports" / "draco" / "d-0.md").exists())
        self.assertEqual(other["status"], "completed")
        self.assertUnfinished(summary, [("draco:d-0", "research", "failed", "report_not_fetched")])

    def test_the_options_lower_the_ceiling_of_the_preset_and_do_not_raise_it(self):
        summary, results, output = self.run_batch(max_cost_usd=0.2, max_wall_clock_ms=30000, timeout_seconds=42)
        for body in self.stub.creates():
            self.assertEqual((body["harness"]["maxCostUsd"], body["harness"]["maxWallClockMs"]), (0.2, 30000))
        self.assertTrue(all(result["spend"]["reservation_usd"] == 0.2 for result in results))
        run = json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))
        self.assertEqual((run["limits"], run["timeout_seconds"]), ({"max_cost_usd": 0.2, "max_wall_clock_ms": 30000}, 42))
        self.stub.requests.clear()
        _, results, _ = self.run_batch(max_cost_usd=2.0, max_wall_clock_ms=999_999)
        for body in self.stub.creates():
            self.assertEqual((body["harness"]["maxCostUsd"], body["harness"]["maxWallClockMs"]), (0.35, 60000))
        self.assertTrue(all(result["spend"]["reservation_usd"] == 0.35 for result in results))

    def test_the_deep_preset_has_its_limits_and_the_runner_adds_time_to_the_wall_clock_limit(self):
        plan = runner.plan_of(Client(self.stub.origin), self.options(depth="deep", optimize_for="quality", writer_mode="sota", sota_writer_label="gpt-5.2"))
        self.assertEqual((plan.mode, plan.depth, plan.max_cost_usd, plan.max_wall_clock_ms, plan.timeout_seconds), ("deep", "deep", 1.5, 120000, 180.0))
        self.assertEqual((plan.optimize_for, plan.writer_mode), ("quality", "sota"))
        self.assertEqual(plan.capabilities["limits"], {"fast": FAST, "deep": DEEP})
        self.stub.requests.clear()
        _, results, _ = self.run_batch(depth="deep")
        self.assertTrue(all(body["depth"] == "deep" and body["harness"]["maxCostUsd"] == 1.5 for body in self.stub.creates()))
        self.assertTrue(all(result["spend"]["reservation_usd"] == 1.5 for result in results))

    def test_the_batch_refuses_what_it_cannot_run_before_it_makes_a_run(self):
        self.stub.sota = False
        cases = [
            (dict(writer_mode="sota"), "--writer-mode sota needs --sota-writer-label"),
            (dict(writer_mode="sota", sota_writer_label="  "), "--writer-mode sota needs --sota-writer-label"),
            (dict(writer_mode="sota", sota_writer_label="gpt-5.2"), "no SOTA writer"),
            (dict(retrieval="  "), "--retrieval"),
            (dict(cache=self.root / "elsewhere"), "is not in the cache"),
            (dict(concurrency=0), "concurrency must be 1 or more"),
            (dict(limit=0), "limit must be 1 or more"),
            (dict(optimize_for="speed"), "optimize_for must be one of"),
            (dict(poll_interval_seconds=0), "poll-interval-s"),
            (dict(pause_seconds=-1), "pause-s must be zero or more"),
            (dict(max_wall_clock_ms=0), "max-wall-clock-ms must be above zero"),
            (dict(max_cost_usd=0), "max-cost-usd must be above zero"),
            (dict(depth="standard"), "Unknown depth"),
            (dict(writer_mode="best"), "writer_mode must be one of"),
            (dict(budget_usd=0), "budget of a batch must be above zero"),
        ]
        for members, message in cases:
            with self.subTest(members=members):
                output = self.output()
                with self.assertRaises(ValueError) as caught:
                    self.run_batch(output=output, **members)
                self.assertIn(message, str(caught.exception))
                self.assertFalse(output.exists())
        self.assertEqual(self.stub.creates(), [])
        # An output directory that holds the files of an earlier batch keeps them.
        output = self.root / "out" / "earlier"
        output.mkdir(parents=True)
        (output / "earlier.txt").write_text("earlier", encoding="utf-8")
        with self.assertRaises(ValueError) as caught:
            self.run_batch(output=output)
        self.assertIn("holds files. Give a new directory for each batch", str(caught.exception))
        self.assertEqual(sorted(path.name for path in output.iterdir()), ["earlier.txt"])
        self.assertEqual(self.stub.creates(), [])

    def test_the_run_record_states_the_build_the_modes_the_retrieval_conditions_and_the_baseline(self):
        _, results, output = self.run_batch(conditions=(("search", "parallel,exa"), ("note", "candidate 7")))
        run = json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))
        self.assertEqual(run["build"], {"source": "option", "commit": "test-build", "dirty": None, "changes": None, "changes_sha256": None})
        self.assertEqual((run["kind"], run["research_mode"], run["depth"], run["optimize_for"], run["writer_mode"], run["writer_label"]), ("http", "fast", "quick", "balanced", "default", "stub-writer"))
        self.assertEqual((run["limits"], run["ceiling_limits"]), ({"max_cost_usd": 0.35, "max_wall_clock_ms": 60000}, FAST))
        self.assertEqual(run["request"], {**self.stub.creates()[0], "topic": "<the prompt of the task>"})
        self.assertEqual(run["retrieval"], {"conditions": RETRIEVAL, "cache": runner.SERVICE_CACHE, "concurrency": 4})
        self.assertEqual(run["conditions"], {"search": "parallel,exa", "note": "candidate 7"})
        self.assertEqual(run["system"]["name"], "deep-sprinter")
        self.assertEqual((run["system"]["path"], run["system"]["harness"], run["system"]["api_origin"]), (f"POST {RUNS}", "massively_parallel", self.stub.origin))
        self.assertEqual(run["system"]["openapi_version"], "stub-1")
        # The digest of the OpenAPI document of the API does not depend on the order of its members.
        document = Client(self.stub.origin).openapi()
        self.assertEqual(run["system"]["openapi_sha256"], hashlib.sha256(json.dumps(document, sort_keys=True).encode("utf-8")).hexdigest())
        self.assertNotEqual(json.dumps(document), json.dumps(document, sort_keys=True))
        # The legacy baseline that pairs with the batch: upstream measures the single agent loop, without `/v1`.
        self.assertEqual(run["legacy_baseline"], {"name": "upstream-single-agent", "harness": "single agent loop", "entry": "src/bench.ts", "uses_v1": False, "manifest_commit": UPSTREAM_COMMIT})
        pins = json.loads(self.manifest.read_text(encoding="utf-8"))["benchmarks"]
        self.assertEqual(run["manifest"]["sha256"], hashlib.sha256(self.manifest.read_bytes()).hexdigest())
        self.assertEqual(run["manifest"]["upstream_commit"], UPSTREAM_COMMIT)
        self.assertEqual({name: (pin["publisher"], pin["revision"], pin["file"], pin["sha256"]) for name, pin in run["manifest"]["benchmarks"].items()}, {name: tuple(pin[name] for name in ("publisher", "revision", "file", "sha256")) for name, pin in pins.items()})
        self.assertEqual([(task["benchmark"], task["id"], task["row"]) for task in run["tasks"]], [("draco", "d-0", 0), ("draco", "d-1", 1), ("researchrubrics", "r-0", 0)])
        self.assertEqual((run["budget_usd"], run["timeout_seconds"], run["poll_interval_seconds"], run["version"]), (6.0, 120.0, 0.02, 1))
        # A comparison needs the family of the model that writes the reports (spec.md §13.3). The label of the stand-in
        # names no family of eval/judges.json. The label of the research model of the service names one.
        self.assertEqual(run["writer_family"], None)
        self.stub.writer_label = "qwen-3.8-27b"
        _, _, output = self.run_batch()
        named = json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))
        self.assertEqual(tuple(named[key] for key in ("writer_label", "writer_family")), ("qwen-3.8-27b", "qwen"))
        # In the mode `sota`, the frontier writer writes the reports, and its label comes from the option.
        self.stub.sota = True
        _, _, output = self.run_batch(writer_mode="sota", sota_writer_label="gpt-5.2")
        named = json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))
        self.assertEqual(tuple(named[key] for key in ("writer_mode", "writer_label", "writer_family")), ("sota", "gpt-5.2", "gpt"))
        self.assertRegex(run["started_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
        # Each result states the cache condition of its run.
        self.assertEqual({result["cache"] for result in results}, {runner.SERVICE_CACHE})

    def test_a_task_waits_the_stated_seconds_before_it_starts_after_the_first_tasks_of_the_pool(self):
        waits = []
        summary, results, output = self.run_batch(pause_seconds=5, concurrency=2, sleep=waits.append)
        # Three tasks run in two slots. The third task takes the slot that the first task set free, and it waits there.
        self.assertEqual([wait for wait in waits if wait == 5], [5])
        self.assertEqual(summary["ok"], True)
        run = json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))
        self.assertEqual(run["pause_seconds"], 5)
        # Without a pause, a task that waits in a slot makes no wait.
        waits.clear()
        self.run_batch(concurrency=2, sleep=waits.append)
        self.assertEqual([wait for wait in waits if wait == 0], [])

    def test_the_command_exits_with_zero_when_the_work_is_complete_and_with_one_when_it_is_not(self):
        self.dataset(["first question", "slow"])
        output = self.output()
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            code = cli.main(["bench", "--api", self.stub.origin, "--manifest", str(self.manifest), "--cache", str(self.cache), "--output", str(output), "--retrieval", RETRIEVAL, "--build", "test-build", "--timeout-s", "0.3", "--poll-interval-s", "0.05", "--condition", "search=parallel,exa", "--condition", "note=candidate 7"])
        self.assertEqual(code, 1)
        text = printed.getvalue()
        self.assertIn(f"Output: {output}", text)
        self.assertIn("Unfinished work: 1 entries.", text)
        self.assertIn("draco:d-1: research timed_out (timeout). The runner cancelled the run at its time limit.", text)
        results = json.loads((output / batch.TASKS_FILE).read_text(encoding="utf-8"))
        run = json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))
        self.assertEqual((run["conditions"], run["timeout_seconds"], run["poll_interval_seconds"]), ({"search": "parallel,exa", "note": "candidate 7"}, 0.3, 0.05))
        self.stub.key = "secret-key"
        with mock.patch.dict(os.environ, {"BENCH_TEST_KEY": "secret-key"}), contextlib.redirect_stdout(io.StringIO()) as printed, contextlib.redirect_stderr(io.StringIO()) as printed_error:
            # Without `--output`, the batch gets a new directory under the default path, with the identifier of the batch.
            with mock.patch.object(batch, "DEFAULT_OUTPUT", self.root / "default"), self.assertRaises(SystemExit) as stopped:
                cli.main(["bench", "--api", self.stub.origin, "--api-key-env", "BENCH_TEST_KEY", "--manifest", str(self.manifest), "--cache", str(self.cache), "--retrieval", RETRIEVAL, "--build", "test-build", "--limit", "1", "--condition", "no-value"])
            self.assertEqual(stopped.exception.code, 1)
            self.assertIn("bench: 'no-value' is not a condition of the form NAME=VALUE.", printed_error.getvalue())
            self.assertFalse((self.root / "default").exists())
            with mock.patch.object(batch, "DEFAULT_OUTPUT", self.root / "default"):
                code = cli.main(["bench", "--api", self.stub.origin, "--api-key-env", "BENCH_TEST_KEY", "--manifest", str(self.manifest), "--cache", str(self.cache), "--retrieval", RETRIEVAL, "--build", "test-build", "--limit", "1"])
        self.assertEqual(code, 0)
        self.assertIn("Unfinished work: none.", printed.getvalue())
        (default,) = (self.root / "default").iterdir()
        self.assertEqual(json.loads((default / batch.RUN_FILE).read_text(encoding="utf-8"))["batch_id"], default.name)
        # Without the key of the API, the batch ends before its first run.
        refused = self.output()
        # A batch that ends before its output directory comes into being prints no path.
        with mock.patch.dict(os.environ, {"BENCH_TEST_KEY": ""}), contextlib.redirect_stdout(io.StringIO()) as printed, contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
            cli.main(["bench", "--api", self.stub.origin, "--api-key-env", "BENCH_TEST_KEY", "--manifest", str(self.manifest), "--cache", str(self.cache), "--retrieval", RETRIEVAL, "--build", "test-build", "--output", str(refused)])
        self.assertEqual((stopped.exception.code, printed.getvalue(), refused.exists()), (1, "", False))
        self.assertIn("bench: The API at", printed_error.getvalue())
        self.assertIn("refused a read before the batch: unauthorized:", printed_error.getvalue())
        self.assertEqual((len(self.stub.creates()), refused.exists()), (3, False))


class GradingTests(BenchCase):
    def setUp(self):
        super().setUp()
        self.dataset(["first question", "second question"], ["third question"])
        self.api(delay=0.05)

    def entries(self):
        return batch.tasks_of(self.manifest, self.cache)[2]

    def test_the_grading_stage_reads_the_stored_reports_after_the_research_stage(self):
        stub = self.stub

        class Counting(JudgeStub):
            # The number of requests that the API got when each call of the judge came.
            def __init__(self):
                super().__init__(price=0.01)
                self.requests = []

            def judge(self, task, criterion, report):
                self.requests.append(len(stub.requests))
                return super().judge(task, criterion, report)

        judge = Counting()
        summary, results, output = self.run_batch(judge=judge)
        # The grading stage makes no request to the API, so it makes no research run.
        self.assertEqual((len(self.stub.creates()), judge.requests), (3, [len(stub.requests)] * 3))
        self.assertEqual(sorted(judge.calls), [("d-0", "d-0:0"), ("d-1", "d-1:0"), ("r-0", "r-0:0")])
        for result in results:
            path = output / "verdicts" / result["benchmark"] / f"{result['id']}.jsonl"
            record = json.loads(path.read_text(encoding="utf-8"))
            entry = next(entry for entry in self.entries() if entry[2].id == result["id"])
            self.assertEqual(
                record,
                {
                    "task_id": result["id"],
                    "benchmark": result["benchmark"],
                    "criterion_id": f"{result['id']}:0",
                    "met": True,
                    "judge": "stub",
                    "report_sha256": hashlib.sha256((output / result["report"]).read_bytes()).hexdigest(),
                    "rubric_sha256": grading.rubric_sha256(entry),
                    "judge_sha256": grading.judge_sha256(judge),
                    "model": "stub-model",
                    "confidence": 0.9,
                    "reasoning": "The stand-in read the report.",
                    "tokens_used": 120,
                    "known_cost_usd": 0.01,
                    "estimated_cost_usd": None,
                    "duration_seconds": record["duration_seconds"],
                },
            )
            self.assertEqual((result["grading"]["status"], result["grading"]["judged"], result["grading"]["known_usd"]), ("graded", 1, 0.01))
        self.assertEqual(summary["grading"], {"requested": True, "graded": 3, "incomplete": 0, "incomplete_reasons": {}, "not_graded": 0, "spend_usd": {"known_usd": 0.03, "unknown_usd": 0.0}})
        # One budget covers the research stage and the grading stage.
        self.assertEqual((summary["budget"]["known_usd"], summary["budget"]["unknown_usd"], summary["budget"]["available_usd"]), (0.0675, 0.0015, 5.931))
        # The record of the judge states the digest of its configuration, so that `score` finds its verdicts without the judge.
        self.assertEqual(json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))["judge"], {"name": "stub", "model": "stub-model", "price_usd": 0.01, "judge_sha256": grading.judge_sha256(judge)})
        self.assertUnfinished(summary, [])
        # The scorer of T030 reads the verdict files of the batch.
        draco = [task for benchmark, _, task in self.entries() if benchmark == "draco"]
        scored = scoring.score_verdict_files("draco", draco, output / "verdicts" / "draco")
        self.assertEqual((scored["totals"]["tasks"], scored["totals"]["score"], scored["totals"]["pass_rate"], scored["without_verdicts"]), (2, 1.0, 1.0, []))

    def test_without_a_judge_the_grading_stage_does_not_run(self):
        summary, results, output = self.run_batch()
        self.assertEqual(summary["grading"], {"requested": False, "graded": 0, "incomplete": 0, "incomplete_reasons": {}, "not_graded": 0, "spend_usd": {"known_usd": 0.0, "unknown_usd": 0.0}})
        self.assertIsNone(json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))["judge"])
        self.assertFalse((output / batch.VERDICTS).exists())
        self.assertIn("Grading: not requested. The reports are stored for the grading step.", batch.summary_lines(summary))

    def test_incomplete_grading_is_marked_apart_from_a_task_that_failed(self):
        self.dataset(["fail", "first question"], criteria=2)
        judge = JudgeStub(price=0.01, refuse={"d-1:1"})
        summary, results, output = self.run_batch(judge=judge)
        failed, other = results
        self.assertEqual(
            failed["grading"],
            {"status": "not_graded", "reason": "no_report", "detail": "The research stage left no report to grade.", "criteria": 2, "judged": 0, "known_usd": 0.0, "unknown_usd": 0.0},
        )
        self.assertEqual((other["status"], other["grading"]["status"], other["grading"]["reason"], other["grading"]["judged"], other["grading"]["criteria"]), ("completed", "incomplete", "error", 1, 2))
        self.assertIn("RuntimeError: The provider refused the call of the judge.", other["grading"]["detail"])
        # The refused call can have reached the provider, so its reservation stays charged.
        self.assertEqual((other["grading"]["known_usd"], other["grading"]["unknown_usd"]), (0.01, 0.01))
        self.assertEqual(judge.calls, [("d-1", "d-1:0"), ("d-1", "d-1:1")])
        self.assertEqual(len((output / "verdicts" / "draco" / "d-1.jsonl").read_text(encoding="utf-8").splitlines()), 1)
        self.assertEqual(summary["grading"]["incomplete"], 1)
        self.assertEqual(summary["grading"]["incomplete_reasons"], {"error": 1})
        self.assertEqual(summary["grading"]["not_graded"], 1)
        self.assertUnfinished(
            summary,
            [
                ("draco:d-0", "research", "failed", "low_expected_value"),
                ("draco:d-0", "grading", "not_graded", "no_report"),
                ("draco:d-1", "grading", "incomplete", "error"),
            ],
        )
        self.assertIn("draco:d-1: grading incomplete (error).", "\n".join(batch.summary_lines(summary)))

    def test_the_grading_calls_stop_when_the_budget_of_the_batch_is_exhausted(self):
        self.dataset(["first question", "second question"], criteria=2)

        class Paired(JudgeStub):
            # Each task reserves its first call before the other task states the charge of its call.
            def __init__(self):
                super().__init__(price=0.1)
                self.gate = threading.Barrier(2)

            def judge(self, task, criterion, report):
                if criterion.id.endswith(":0"):
                    self.gate.wait(timeout=30)
                return super().judge(task, criterion, report)

        judge = Paired()
        summary, results, output = self.run_batch(judge=judge, budget_usd=0.4)
        # The two runs charge 0.026 USD. Each grading call reserves 0.1 USD. Three calls pass, and the fourth does not.
        self.assertEqual(len(judge.calls), 3)
        self.assertEqual(sorted(result["grading"]["judged"] for result in results), [1, 2])
        self.assertEqual(sorted(result["grading"]["status"] for result in results), ["graded", "incomplete"])
        self.assertEqual(summary["grading"]["incomplete_reasons"], {"budget": 1})
        incomplete = next(result for result in results if result["grading"]["status"] == "incomplete")
        self.assertIn("available budget (0.074000 USD) is below the estimate 0.100000 USD of the next grading call", incomplete["grading"]["detail"])
        stored = json.loads((output / batch.BUDGET_FILE).read_text(encoding="utf-8"))
        self.assertEqual((stored["spent_usd"], stored["available_usd"], stored["reserved_usd"]), (0.326, 0.074, 0.0))

    def test_an_interrupt_in_the_grading_stage_keeps_the_verdicts_in_flight_and_states_the_criteria_without_one(self):
        self.dataset(["first question", "second question"], ["third question"], criteria=2)
        _, results, output = self.run_batch()
        entries = self.entries()
        held = threading.Barrier(len(entries) + 1)
        gate = threading.Event()
        disarmed = threading.Event()

        class Held(JudgeStub):
            # The first call of each task ends only when the batch stops.
            def judge(self, task, criterion, report):
                if criterion.id.endswith(":0"):
                    held.wait(timeout=60)
                    gate.wait(60)
                return super().judge(task, criterion, report)

        def interrupt(signum, frame):
            raise KeyboardInterrupt

        def interrupt_later():
            try:
                held.wait(timeout=60)
            except threading.BrokenBarrierError:
                return
            # The interrupt comes when the first call of each task is in flight.
            if not disarmed.wait(0.1):
                os.kill(os.getpid(), signal.SIGALRM)

        judge = Held(price=0.01)
        stop = batch.Stopped()
        stop.add_waker(gate.set)
        previous = signal.signal(signal.SIGALRM, interrupt)
        armed = threading.Thread(target=interrupt_later, daemon=True)
        armed.start()
        budget = BatchBudget(1.0)
        try:
            graded = grading.grade_batch(judge, entries, output, budget, results, stop=stop)
        finally:
            # The thread is done before the earlier handler of the signal is back.
            disarmed.set()
            armed.join(60)
            signal.signal(signal.SIGALRM, previous)
        self.assertEqual(len(judge.calls), 3)
        for result in graded:
            # The verdict of the call in flight is stored. The second criterion has no verdict, and its call did not start.
            self.assertEqual((result["grading"]["status"], result["grading"]["reason"], result["grading"]["judged"], result["grading"]["known_usd"]), ("incomplete", "interrupted", 1, 0.01))
            self.assertEqual(len((output / "verdicts" / result["benchmark"] / f"{result['id']}.jsonl").read_text(encoding="utf-8").splitlines()), 1)
        summary = batch.summarize(json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8")), graded, budget)
        self.assertEqual((summary["grading"]["incomplete"], summary["grading"]["incomplete_reasons"], summary["grading"]["spend_usd"], summary["budget"]["reserved_usd"], summary["ok"]), (3, {"interrupted": 3}, {"known_usd": 0.03, "unknown_usd": 0.0}, 0.0, False))
        self.assertUnfinished(summary, [("draco:d-0", "grading", "incomplete", "interrupted"), ("draco:d-1", "grading", "incomplete", "interrupted"), ("researchrubrics:r-0", "grading", "incomplete", "interrupted")])

    def test_a_judge_that_states_no_charge_leaves_the_price_of_its_call_charged_as_unknown(self):
        judge = JudgeStub(price=0.02, known=False)
        summary, results, _ = self.run_batch(judge=judge)
        self.assertTrue(all(result["grading"]["status"] == "graded" for result in results))
        self.assertEqual(summary["grading"]["spend_usd"], {"known_usd": 0.0, "unknown_usd": 0.06})
        self.assertEqual(summary["budget"]["unknown_usd"], 0.0615)

    def test_a_verdict_that_does_not_parse_is_an_error_and_never_a_verdict(self):
        class Broken(JudgeStub):
            def judge(self, task, criterion, report):
                return "no"

        judge = Broken()
        summary, results, output = self.run_batch(judge=judge)
        self.assertTrue(all(result["grading"]["status"] == "incomplete" and result["grading"]["reason"] == "error" for result in results))
        self.assertIn("AttributeError", results[0]["grading"]["detail"])
        self.assertFalse((output / batch.VERDICTS).exists())

    def test_a_later_grading_grades_only_the_criteria_without_a_verdict_for_the_report_the_rubric_and_the_judge(self):
        self.dataset(["first question"], criteria=2)
        _, results, output = self.run_batch()
        entries = self.entries()
        judge = JudgeStub()
        first = grading.grade_batch(judge, entries, output, BatchBudget(1.0), results, stop=batch.Stopped())
        self.assertEqual((len(judge.calls), [result["grading"]["status"] for result in first]), (2, ["graded"]))
        again = grading.grade_batch(judge, entries, output, BatchBudget(1.0), results, stop=batch.Stopped())
        self.assertEqual((len(judge.calls), again[0]["grading"]["judged"]), (2, 2))
        path = output / "verdicts" / "draco" / "d-0.jsonl"
        # Each record states the key of its verdict: the report, the rubric and the judge.
        entry = entries[0]
        digest = hashlib.sha256((output / results[0]["report"]).read_bytes()).hexdigest()
        self.assertEqual(
            [(record["report_sha256"], record["rubric_sha256"], record["judge"], record["judge_sha256"]) for record in grading.stored_verdicts(path).values()],
            [(digest, grading.rubric_sha256(entry), "stub", grading.judge_sha256(judge))] * 2,
        )
        # A last record that an interrupt cut is removed, and the criteria keep their verdicts.
        with path.open("a", encoding="utf-8") as stream:
            stream.write('{"task_id": "d-0", "criterion_id": "d-0:1", "met": tr')
        resumed = grading.grade_batch(judge, entries, output, BatchBudget(1.0), results, stop=batch.Stopped())
        self.assertEqual((len(judge.calls), resumed[0]["grading"]["status"], len(path.read_text(encoding="utf-8").splitlines())), (2, "graded", 2))
        # A change in the report makes the verdicts of the earlier content void.
        (output / results[0]["report"]).write_text("A new report that the stub wrote.\n", encoding="utf-8")
        changed = grading.grade_batch(judge, entries, output, BatchBudget(1.0), results, stop=batch.Stopped())
        self.assertEqual((len(judge.calls), changed[0]["grading"]["judged"]), (4, 2))
        # Another judge grades the report again. Then the judge `stub` grades it again, because its last records
        # are not the last records of the file.
        other = JudgeStub()
        other.name = "another-judge"
        grading.grade_batch(other, entries, output, BatchBudget(1.0), results, stop=batch.Stopped())
        self.assertEqual((len(other.calls), len(path.read_text(encoding="utf-8").splitlines())), (2, 6))
        last = grading.grade_batch(judge, entries, output, BatchBudget(1.0), results, stop=batch.Stopped())
        self.assertEqual((len(judge.calls), len(path.read_text(encoding="utf-8").splitlines())), (6, 8))
        self.assertEqual(sorted(scoring.read_verdicts(path)), ["d-0:0", "d-0:1"])
        self.assertEqual([json.loads(line)["report_sha256"] for line in path.read_text(encoding="utf-8").splitlines()[-2:]], [hashlib.sha256(b"A new report that the stub wrote.\n").hexdigest()] * 2)
        # A bad line in the middle of a verdict file is an error of that task, and not a verdict. The stored records stay.
        lines = path.read_text(encoding="utf-8").splitlines()
        path.write_text("\n".join(lines[:3] + ["not a record"] + lines[3:]) + "\n", encoding="utf-8")
        # The error keeps the spend of the earlier grading.
        broken = grading.grade_batch(judge, entries, output, BatchBudget(1.0), last, stop=batch.Stopped())
        self.assertEqual((broken[0]["grading"]["status"], broken[0]["grading"]["reason"], broken[0]["grading"]["judged"], broken[0]["grading"]["known_usd"]), ("incomplete", "error", 0, 0.02))
        self.assertIn("Line 4 of", broken[0]["grading"]["detail"])
        self.assertEqual(len(path.read_text(encoding="utf-8").splitlines()), 9)

    def test_a_task_without_a_report_is_not_graded_and_the_judge_gets_the_report_only(self):
        self.dataset(["fail"])
        _, results, output = self.run_batch()
        judge = JudgeStub()
        graded = grading.grade_batch(judge, self.entries(), output, BatchBudget(1.0), results, stop=batch.Stopped())
        self.assertEqual((judge.calls, graded[0]["grading"]["reason"]), ([], "no_report"))
        self.assertFalse((output / batch.VERDICTS).exists())

    def test_a_verdict_file_can_have_lines_without_a_record(self):
        root = Path(tempfile.mkdtemp(prefix="t031-verdicts-"))
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        path = root / "d-0.jsonl"
        first, second = {"criterion_id": "d-0:0", "met": True}, {"criterion_id": "d-0:1", "met": False}
        path.write_text("\n".join(["", json.dumps(first), "  ", json.dumps(second), ""]) + "\n", encoding="utf-8")
        self.assertEqual(grading.stored_verdicts(path), {"d-0:0": first, "d-0:1": second})
        self.assertEqual(grading.stored_verdicts(root / "absent.jsonl"), {})
        # The last record of a criterion is the one that counts.
        path.write_text(json.dumps(first) + "\n" + json.dumps({**first, "met": False}) + "\n", encoding="utf-8")
        self.assertEqual(grading.stored_verdicts(path), {"d-0:0": {**first, "met": False}})
        # With a key, a criterion counts only when its last record has each member of the key.
        keyed = {"criterion_id": "d-0:1", "met": True, "report_sha256": "a", "rubric_sha256": "b", "judge": "stub", "judge_sha256": "c"}
        stale = {**keyed, "criterion_id": "d-0:0", "met": False, "report_sha256": "0"}
        path.write_text(json.dumps(keyed) + "\n" + json.dumps(stale) + "\n", encoding="utf-8")
        key = {"report_sha256": "a", "rubric_sha256": "b", "judge": "stub", "judge_sha256": "c"}
        self.assertEqual(grading.stored_verdicts(path, key), {"d-0:1": keyed})
        # A record of another judge configuration is not a verdict for this configuration.
        self.assertEqual(grading.stored_verdicts(path, {**key, "judge_sha256": "d"}), {})
        self.assertEqual(grading.stored_verdicts(path), {"d-0:0": stale, "d-0:1": keyed})

    def test_a_change_of_the_rubric_or_of_the_configuration_of_the_judge_grades_the_task_again(self):
        self.dataset(["first question"], criteria=2)
        _, results, output = self.run_batch()
        entry = self.entries()[0]
        budget, stop = BatchBudget(1.0), batch.Stopped()
        judge = JudgeStub()
        first = grading.grade_batch(judge, [entry], output, budget, results, stop=stop)
        self.assertEqual((len(judge.calls), first[0]["grading"]["judged"]), (2, 2))
        path = output / "verdicts" / "draco" / "d-0.jsonl"

        class OtherModel(JudgeStub):
            # The same name as `stub`, and another configuration.
            def describe(self) -> dict:
                return {**super().describe(), "model": "stub-model-2"}

            def configuration(self) -> dict:
                return {"model": "stub-model-2"}

        other = OtherModel()
        second = grading.grade_batch(other, [entry], output, budget, results, stop=stop)
        self.assertEqual((len(other.calls), second[0]["grading"]["judged"]), (2, 2))
        self.assertNotEqual(grading.judge_sha256(other), grading.judge_sha256(judge))
        # The last records are those of the other configuration, so the first judge grades the report again.
        third = grading.grade_batch(judge, [entry], output, budget, results, stop=stop)
        self.assertEqual((len(judge.calls), third[0]["grading"]["judged"]), (4, 2))
        self.assertEqual(len(path.read_text(encoding="utf-8").splitlines()), 6)
        # A price changes no verdict. A judge with the same configuration shares the verdicts.
        cheaper = JudgeStub(price=0.002)
        fourth = grading.grade_batch(cheaper, [entry], output, budget, results, stop=stop)
        self.assertEqual((len(cheaper.calls), fourth[0]["grading"]["judged"]), (0, 2))
        # A change in the rubric makes the verdicts void: here the text of a criterion changes.
        benchmark, pin, task = entry
        rubric = (dataclasses.replace(task.criteria[0], text="Another criterion."), task.criteria[1])
        changed = (benchmark, pin, dataclasses.replace(task, criteria=rubric))
        self.assertNotEqual(grading.rubric_sha256(changed), grading.rubric_sha256(entry))
        # The pin of the dataset and the prompt of the task are parts of the version of the rubric too.
        self.assertNotEqual(grading.rubric_sha256((benchmark, {**pin, "revision": "r2"}, task)), grading.rubric_sha256(entry))
        self.assertNotEqual(grading.rubric_sha256((benchmark, pin, dataclasses.replace(task, prompt="Another question"))), grading.rubric_sha256(entry))
        fifth = grading.grade_batch(cheaper, [changed], output, budget, results, stop=stop)
        self.assertEqual((len(cheaper.calls), fifth[0]["grading"]["judged"]), (2, 2))
        self.assertEqual(
            [(record["rubric_sha256"], record["judge_sha256"]) for record in grading.stored_verdicts(path).values()],
            [(grading.rubric_sha256(changed), grading.judge_sha256(cheaper))] * 2,
        )

    def test_an_error_in_the_estimate_of_a_later_call_charges_nothing_and_ends_the_grading_of_its_task(self):
        self.dataset(["first question"], criteria=2)
        _, results, output = self.run_batch()

        class Unpriced(JudgeStub):
            # The estimate of the second criterion fails after the first call ended.
            def estimate_usd(self, task, criterion):
                if criterion.id == "d-0:1":
                    raise ValueError("The price of the model is unknown.")
                return super().estimate_usd(task, criterion)

        judge, stop, budget = Unpriced(), batch.Stopped(), BatchBudget(1.0)
        graded = grading.grade_batch(judge, self.entries(), output, budget, results, stop=stop, concurrency=1)
        self.assertEqual(judge.calls, [("d-0", "d-0:0")])
        self.assertEqual(
            graded[0]["grading"],
            {"status": "incomplete", "reason": "error", "detail": "ValueError: The price of the model is unknown.", "criteria": 2, "judged": 1, "known_usd": 0.01, "unknown_usd": 0.0},
        )
        # The call that ended has its known charge. No reservation was in flight at the error, so nothing else is charged.
        self.assertEqual((budget.known_usd, budget.unknown_usd, budget.reserved_usd), (0.01, 0.0, 0.0))

    def test_an_error_that_states_the_charge_of_its_call_charges_that_amount(self):
        self.dataset(["first question"], criteria=2)

        class Refused(RuntimeError):
            # The provider refused the call and billed nothing.
            known_usd = 0.0

        class Refusing(JudgeStub):
            def judge(self, task, criterion, report):
                raise Refused("The provider refused the request.")

        judge = Refusing()
        summary, results, _ = self.run_batch(judge=judge)
        for result in results:
            self.assertEqual((result["grading"]["status"], result["grading"]["reason"], result["grading"]["judged"]), ("incomplete", "error", 0))
        # The reservation of 0.01 USD of each refused call charges nothing.
        self.assertEqual(summary["grading"]["spend_usd"], {"known_usd": 0.0, "unknown_usd": 0.0})
        self.assertEqual((summary["budget"]["known_usd"], summary["budget"]["unknown_usd"], summary["budget"]["available_usd"]), (0.0125, 0.0005, 5.987))

    def test_a_later_grading_grades_only_the_criteria_that_have_no_verdict_and_keeps_the_spend_of_the_earlier_part(self):
        self.dataset(["first question"], criteria=3)
        _, results, output = self.run_batch()
        entries = self.entries()
        first_judge = JudgeStub(refuse={"d-0:1"})
        first = grading.grade_batch(first_judge, entries, output, BatchBudget(1.0), results, stop=batch.Stopped())
        # The first criterion has its verdict. The call for the second did not succeed, so the third did not start.
        self.assertEqual(first_judge.calls, [("d-0", "d-0:0"), ("d-0", "d-0:1")])
        self.assertEqual(first[0]["grading"], {"status": "incomplete", "reason": "error", "detail": "RuntimeError: The provider refused the call of the judge.", "criteria": 3, "judged": 1, "known_usd": 0.01, "unknown_usd": 0.01})
        later = JudgeStub()
        second = grading.grade_batch(later, entries, output, BatchBudget(1.0), first, stop=batch.Stopped())
        # Only the two criteria without a verdict get a call. The spend of the earlier part stays in the result.
        self.assertEqual(later.calls, [("d-0", "d-0:1"), ("d-0", "d-0:2")])
        self.assertEqual(second[0]["grading"], {"status": "graded", "reason": None, "detail": None, "criteria": 3, "judged": 3, "known_usd": 0.03, "unknown_usd": 0.01})
        self.assertEqual([json.loads(line)["criterion_id"] for line in (output / "verdicts" / "draco" / "d-0.jsonl").read_text(encoding="utf-8").splitlines()], ["d-0:0", "d-0:1", "d-0:2"])

    def test_a_criterion_that_the_budget_refuses_ends_the_grading_of_its_task(self):
        self.dataset(["first question"], criteria=2)
        _, results, output = self.run_batch()

        class Priced(JudgeStub):
            # The first criterion is dear, and the second is cheap.
            def estimate_usd(self, task, criterion):
                return {"d-0:0": 0.6, "d-0:1": 0.1}[criterion.id]

        judge = Priced()
        graded = grading.grade_batch(judge, self.entries(), output, BatchBudget(0.3), results, stop=batch.Stopped())
        self.assertEqual(judge.calls, [])
        self.assertEqual(graded[0]["grading"], {"status": "incomplete", "reason": "budget", "detail": "The available budget (0.300000 USD) is below the estimate 0.600000 USD of the next grading call.", "criteria": 2, "judged": 0, "known_usd": 0.0, "unknown_usd": 0.0})

    def test_a_call_that_fails_charges_its_reservation_and_ends_the_grading_of_its_task(self):
        self.dataset(["first question"], criteria=2)
        _, results, output = self.run_batch()

        class Dear(JudgeStub):
            def estimate_usd(self, task, criterion):
                return 1 / 3

            def judge(self, task, criterion, report):
                with self._lock:
                    self.calls.append((task.id, criterion.id))
                raise RuntimeError("The provider refused the call of the judge.")

        judge = Dear()
        budget = BatchBudget(1.0)
        graded = grading.grade_batch(judge, self.entries(), output, budget, results, stop=batch.Stopped(), concurrency=1)
        self.assertEqual(graded[0]["grading"], {"status": "incomplete", "reason": "error", "detail": "RuntimeError: The provider refused the call of the judge.", "criteria": 2, "judged": 0, "known_usd": 0.0, "unknown_usd": 0.333333})
        # The second criterion got no call.
        self.assertEqual(judge.calls, [("d-0", "d-0:0")])
        # Each reservation ended as a charge that stays unknown. No later call waits for it.
        self.assertEqual((budget.reserved_usd, budget.known_usd, budget.unknown_usd, budget.available_usd), (0.0, 0.0, 0.333333, 0.666667))

    def test_the_record_of_a_verdict_states_the_seconds_of_its_call_and_a_report_of_one_byte_is_graded(self):
        _, results, output = self.run_batch()
        (output / results[0]["report"]).write_text("x", encoding="utf-8")
        moments = iter([10.0, 10.1234569] + [50.0] * 10)
        judge = JudgeStub()
        graded = grading.grade_batch(judge, self.entries(), output, BatchBudget(1.0), results, stop=batch.Stopped(), concurrency=1, clock=lambda: next(moments))
        self.assertEqual([result["grading"]["status"] for result in graded], ["graded"] * 3)
        record = json.loads((output / "verdicts" / "draco" / "d-0.jsonl").read_text(encoding="utf-8").splitlines()[-1])
        self.assertEqual((record["met"], record["known_cost_usd"], record["estimated_cost_usd"], record["duration_seconds"]), (False, 0.01, None, 0.123))

    def test_the_duration_of_a_verdict_does_not_contain_the_wait_for_the_budget(self):
        _, results, output = self.run_batch()
        now = [100.0]
        admit = batch.admit

        def slow_admit(*arguments, **members):
            # Another call of the batch holds the budget for 30 seconds before each admission.
            now[0] += 30.0
            return admit(*arguments, **members)

        class Timed(JudgeStub):
            # Each call of the judge takes 2 seconds.
            def judge(self, task, criterion, report):
                now[0] += 2.0
                return super().judge(task, criterion, report)

        with mock.patch.object(batch, "admit", slow_admit):
            graded = grading.grade_batch(Timed(), self.entries(), output, BatchBudget(1.0), results, stop=batch.Stopped(), concurrency=1, clock=lambda: now[0])
        self.assertEqual([result["grading"]["status"] for result in graded], ["graded"] * 3)
        durations = [json.loads(path.read_text(encoding="utf-8").splitlines()[-1])["duration_seconds"] for path in sorted((output / "verdicts").glob("*/*.jsonl"))]
        self.assertEqual(durations, [2.0, 2.0, 2.0])

    def test_a_verdict_file_that_is_not_valid_is_an_error_of_its_task_that_states_no_spend(self):
        self.dataset(["first question"])
        _, results, output = self.run_batch()
        path = output / "verdicts" / "draco" / "d-0.jsonl"
        # A last line that does not parse is a record that an interrupt cut. So the bad line is not the last one.
        stored = json.dumps({"criterion_id": "d-0:0", "met": True}) + "\n"
        path.parent.mkdir(parents=True)
        path.write_text("not a record\n" + stored, encoding="utf-8")
        graded = grading.grade_batch(JudgeStub(), self.entries(), output, BatchBudget(1.0), results, stop=batch.Stopped())
        self.assertEqual(graded[0]["grading"], {"status": "incomplete", "reason": "error", "detail": graded[0]["grading"]["detail"], "criteria": 1, "judged": 0, "known_usd": 0.0, "unknown_usd": 0.0})
        self.assertIn("Line 1 of", graded[0]["grading"]["detail"])
        self.assertEqual(path.read_text(encoding="utf-8"), "not a record\n" + stored)

    def test_a_verdict_that_cannot_be_stored_is_an_error_of_its_task_and_keeps_the_charge_of_its_call(self):
        self.dataset(["first question"], criteria=2)
        _, results, output = self.run_batch()
        judge = JudgeStub()
        with mock.patch.object(grading, "_append", side_effect=OSError("No space left on device")):
            graded = grading.grade_batch(judge, self.entries(), output, BatchBudget(1.0), results, stop=batch.Stopped(), concurrency=1)
        self.assertEqual(graded[0]["grading"], {"status": "incomplete", "reason": "error", "detail": "OSError: No space left on device", "criteria": 2, "judged": 0, "known_usd": 0.01, "unknown_usd": 0.0})
        # The call ended and its charge is known. The second criterion got no call.
        self.assertEqual(judge.calls, [("d-0", "d-0:0")])

    def test_an_interrupt_that_comes_to_a_call_of_the_judge_in_its_thread_stops_the_grading_and_keeps_the_spend(self):
        self.dataset(["first question", "second question"], ["third question"], criteria=2)
        _, results, output = self.run_batch()

        class Struck(JudgeStub):
            # The second call of the first task gets an interrupt in its own thread.
            def judge(self, task, criterion, report):
                if criterion.id == "d-0:1":
                    with self._lock:
                        self.calls.append((task.id, criterion.id))
                    raise KeyboardInterrupt
                return super().judge(task, criterion, report)

        judge, stop, budget = Struck(), batch.Stopped(), BatchBudget(1.0)
        graded = grading.grade_batch(judge, self.entries(), output, budget, results, stop=stop, concurrency=1)
        self.assertEqual(judge.calls, [("d-0", "d-0:0"), ("d-0", "d-0:1")])
        self.assertEqual([result["id"] for result in graded], ["d-0", "d-1", "r-0"])
        # The first call has its verdict and its known charge. The interrupted call is a charge that stays unknown.
        self.assertEqual(graded[0]["grading"], {"status": "incomplete", "reason": "interrupted", "detail": batch.INTERRUPTED_DETAIL, "criteria": 2, "judged": 1, "known_usd": 0.01, "unknown_usd": 0.01})
        # The batch stopped, so no later call started.
        for result in graded[1:]:
            self.assertEqual((result["grading"]["status"], result["grading"]["reason"], result["grading"]["judged"], result["grading"]["known_usd"]), ("incomplete", "interrupted", 0, 0.0))
        self.assertEqual((stop.reason, budget.reserved_usd, budget.known_usd, budget.unknown_usd), ("interrupted", 0.0, 0.01, 0.01))
        self.assertEqual(len((output / "verdicts" / "draco" / "d-0.jsonl").read_text(encoding="utf-8").splitlines()), 1)

    def test_an_interrupt_that_comes_to_a_task_outside_its_grading_calls_keeps_a_result_for_each_task(self):
        self.dataset(["first question", "second question"], ["third question"])
        _, results, output = self.run_batch()
        stop, real, struck = batch.Stopped(), grading.grade_task, []

        def struck_task(judge, entry, output, budget, **keywords):
            if entry[2].id == "d-0" and not struck:
                # A reservation is in flight when the interrupt comes.
                struck.append(budget.admit(0.01, GRADING, "draco:d-0:d-0:0"))
                raise KeyboardInterrupt
            return real(judge, entry, output, budget, **keywords)

        budget = BatchBudget(1.0)
        with mock.patch.object(grading, "grade_task", struck_task):
            graded = grading.grade_batch(JudgeStub(), self.entries(), output, budget, results, stop=stop, concurrency=1)
        self.assertEqual([result["id"] for result in graded], ["d-0", "d-1", "r-0"])
        self.assertEqual([(result["grading"]["status"], result["grading"]["reason"], result["grading"]["judged"]) for result in graded], [("incomplete", "interrupted", 0)] * 3)
        # No call is in flight now. The reservation that did not end is a charge that stays unknown.
        self.assertEqual((len(struck), budget.reserved_usd, budget.unknown_usd), (1, 0.0, 0.01))

    def test_an_interrupt_that_comes_to_a_task_before_its_first_call_states_no_charge(self):
        self.dataset(["first question", "second question"])
        _, results, output = self.run_batch()

        class Struck(JudgeStub):
            # The estimate of each call gets an interrupt in the thread of its task. No reservation is in flight then.
            def estimate_usd(self, task, criterion):
                raise KeyboardInterrupt

        judge, stop, budget = Struck(), batch.Stopped(), BatchBudget(1.0)
        graded = grading.grade_batch(judge, self.entries(), output, budget, results, stop=stop, concurrency=1)
        self.assertEqual(judge.calls, [])
        for result in graded:
            self.assertEqual(result["grading"], {"status": "incomplete", "reason": "interrupted", "detail": batch.INTERRUPTED_DETAIL, "criteria": 1, "judged": 0, "known_usd": 0.0, "unknown_usd": 0.0})
        self.assertEqual((stop.reason, budget.reserved_usd, budget.known_usd, budget.unknown_usd), ("interrupted", 0.0, 0.0, 0.0))

    def test_an_interrupt_that_comes_to_a_task_between_its_calls_keeps_the_charge_of_the_call_that_ended(self):
        self.dataset(["first question"], criteria=2)
        _, results, output = self.run_batch()

        class Struck(JudgeStub):
            # The interrupt comes to the estimate of the second call, after the first call ended. No reservation is in flight.
            def estimate_usd(self, task, criterion):
                if criterion.id == "d-0:1":
                    raise KeyboardInterrupt
                return super().estimate_usd(task, criterion)

        judge, stop, budget = Struck(), batch.Stopped(), BatchBudget(1.0)
        graded = grading.grade_batch(judge, self.entries(), output, budget, results, stop=stop, concurrency=1)
        self.assertEqual(judge.calls, [("d-0", "d-0:0")])
        # The first call has its verdict and its known charge. The reservation of that call is not charged a second time.
        self.assertEqual(graded[0]["grading"], {"status": "incomplete", "reason": "interrupted", "detail": batch.INTERRUPTED_DETAIL, "criteria": 2, "judged": 1, "known_usd": 0.01, "unknown_usd": 0.0})
        self.assertEqual((stop.reason, budget.reserved_usd, budget.known_usd, budget.unknown_usd), ("interrupted", 0.0, 0.01, 0.0))
        self.assertEqual(len((output / "verdicts" / "draco" / "d-0.jsonl").read_text(encoding="utf-8").splitlines()), 1)

    def test_at_most_four_grading_calls_run_at_one_time(self):
        self.dataset([f"question {number}" for number in range(8)])
        _, results, output = self.run_batch()
        lock = threading.Lock()
        active, most = [0], [0]
        four = threading.Event()

        class Together(JudgeStub):
            def judge(self, task, criterion, report):
                with lock:
                    active[0] += 1
                    most[0] = max(most[0], active[0])
                    if active[0] >= 4:
                        four.set()
                try:
                    # Each call stays until four calls are in flight.
                    four.wait(10)
                    time.sleep(0.05)
                    return super().judge(task, criterion, report)
                finally:
                    with lock:
                        active[0] -= 1

        graded = grading.grade_batch(Together(), self.entries(), output, BatchBudget(1.0), results, stop=batch.Stopped())
        self.assertEqual([result["grading"]["status"] for result in graded], ["graded"] * 8)
        self.assertEqual(most[0], 4)

    def test_a_verdict_cannot_change(self):
        with self.assertRaises(dataclasses.FrozenInstanceError):
            grading.Verdict(True).met = False

