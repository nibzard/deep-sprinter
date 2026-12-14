"""One HTTP batch against the real `/v1` API and the real worker, in the fixture mode (T031).

The tests make no paid call. They need Bun and a PostgreSQL server, as the replay of `modegolden` does.
"""

import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

from eval.harness import batch, runner
from eval.tests.bench_fixtures import dataset_of

EVAL = batch.EVAL
SERVICE = ["bun", "--no-env-file", "run", str(EVAL / "bench" / "service.ts")]
READY_SECONDS = 200
RETRIEVAL = "The fixture adapters of modegolden. No retrieval provider."
# Each answer of a run states `usage` (T096). In the fixture mode each provider call states its charge, so the known
# charge of a run at its end is `estimatedCostUsd` of its `usage`. No call is then in flight, and no charge is uncertain.
KNOWN_USD = {"d-0": 0.004399, "d-1": 0.003271, "d-2": 0.002154}
RESERVATION_USD = 0.35
# The coverage of the plan of each run at its end, and the stages that each run entered.
COVERAGE = {
    "d-0": {"requiredQuestions": 2, "covered": 1, "partial": 0, "missing": 1},
    "d-1": {"requiredQuestions": 1, "covered": 1, "partial": 0, "missing": 0},
    "d-2": {"requiredQuestions": 1, "covered": 0, "partial": 0, "missing": 1},
}
STAGES = {"d-0": ["queued", "researching", "synthesizing", "verifying"], "d-1": ["queued", "researching", "synthesizing", "verifying"], "d-2": ["queued", "researching", "synthesizing"]}


def postgres_available() -> bool:
    """ True when the service can get a database: a test server, or the PostgreSQL server binaries. """
    if os.environ.get("TEST_DATABASE_URL", "").strip():
        return True
    override = os.environ.get("SPIKE_PG_BIN")
    if override:
        return (Path(override) / "initdb").is_file() and (Path(override) / "postgres").is_file()
    root = Path("/usr/lib/postgresql")
    return root.is_dir() and any(
        (directory / "initdb").is_file() and (directory / "postgres").is_file() for directory in root.glob("*/bin")
    )


def questions(count: int) -> list[str]:
    """ The first questions of the fixture set of `modegolden`. Each one gives a run with a report. """
    return [case["question"] for case in json.loads((EVAL / "modegolden" / "fixtures.json").read_text(encoding="utf-8"))["cases"][:count]]


@unittest.skipUnless(shutil.which("bun") and postgres_available(), "This test needs Bun and a PostgreSQL server.")
class ServiceBatchTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="t031-service-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.services = []
        self.addCleanup(self.stop_services)

    def start(self, key: str = "") -> str:
        """ Starts the service with its private database. The result is the origin of its API. """
        number = len(self.services) + 1
        ready, stop = self.root / f"ready-{number}.json", self.root / f"stop-{number}"
        log = (self.root / f"service-{number}.log").open("w")
        self.addCleanup(log.close)
        command = list(SERVICE)
        if os.environ.get("LOOPER_RESOURCE_PREFIX"):
            # The cleanup of Looper finds the process of the service by the prefix in its command line.
            command += ["--owner", os.environ["LOOPER_RESOURCE_PREFIX"]]
        command += ["--ready", str(ready), "--stop", str(stop)]
        environment = {**os.environ, "DEEP_SPRINTER_API_KEY": key}
        self.services.append((subprocess.Popen(command, cwd=EVAL.parent, stdin=subprocess.PIPE, stdout=log, stderr=log, text=True, env=environment), stop))
        service = self.services[-1][0]
        deadline = time.monotonic() + READY_SECONDS
        while not ready.is_file():
            if service.poll() is not None:
                self.fail(f"The service ended with the status {service.returncode} before its ready file:\n{(self.root / f'service-{number}.log').read_text(encoding='utf-8')}")
            if time.monotonic() > deadline:
                self.fail("The service gave no ready file.")
            time.sleep(0.05)
        return json.loads(ready.read_text(encoding="utf-8"))["origin"]

    def stop_services(self):
        for service, stop in self.services:
            # The service stops at the end of its standard input, and it removes its database before it ends.
            service.stdin.close()
            try:
                service.wait(READY_SECONDS)
            except subprocess.TimeoutExpired:
                stop.write_text("stop", encoding="utf-8")
                try:
                    service.wait(30)
                except subprocess.TimeoutExpired:
                    service.terminate()
                    try:
                        service.wait(30)
                    except subprocess.TimeoutExpired:
                        service.kill()
                        service.wait(30)

    def run_batch(self, origin: str, prompts, **members) -> tuple[dict, list, Path]:
        manifest, cache = dataset_of(self.root / f"data-{len(self.services)}-{time.monotonic_ns()}", prompts)
        output = self.root / f"out-{time.monotonic_ns()}"
        base = {"api": origin, "output": output, "retrieval": RETRIEVAL, "manifest": manifest, "cache": cache, "build": "service-test", "poll_interval_seconds": 0.1}
        base.update(members)
        with contextlib.redirect_stdout(io.StringIO()):
            summary = runner.http_batch(runner.HttpOptions(**base))
        return summary, json.loads((output / batch.TASKS_FILE).read_text(encoding="utf-8")), output

    def sidecar(self, output: Path, task_id: str) -> dict:
        return json.loads((output / batch.REPORTS / "draco" / f"{task_id}.usage.json").read_text(encoding="utf-8"))

    def test_a_batch_through_the_real_api_makes_one_run_for_each_task_and_stores_each_report(self):
        origin = self.start()
        prompts = questions(2) + ["What is the toll of the bridge?"]
        summary, results, output = self.run_batch(origin, prompts, concurrency=3)
        self.assertEqual(len({result["run_id"] for result in results}), 3)
        self.assertEqual([result["status"] for result in results], ["partial", "partial", "failed"])
        # The fixture mode ends each question of its set with a fallback report. The stop reason is that of the case
        # (`sufficient`, or `low_expected_value` when the evidence is not sufficient). An unknown question fails.
        self.assertEqual(results[2]["reason"], "low_expected_value")
        self.assertTrue(all(result["reason"] in ("sufficient", "low_expected_value") for result in results[:2]))
        self.assertTrue(all(result["status"] not in ("timed_out", "not_admitted") for result in results))
        for result, prompt in zip(results, prompts):
            self.assertEqual(result["request"], {"topic": prompt, "depth": "quick", "optimizeFor": "balanced", "harness": {"type": "massively_parallel", "reportWriterMode": "default", "maxCostUsd": 0.35, "maxWallClockMs": 60000}})
            self.assertRegex(result["idempotency_key"], r"^bench-\d{8}T\d{6}Z-[0-9a-f]{4}-\d\d$")
            sidecar = self.sidecar(output, result["id"])
            # The run on the service got the prompt and the settings of the request. Only the prompt differs per task.
            self.assertEqual(sidecar["run_status"], result["run_status"])
            self.assertEqual(sidecar["limits"], {"maxBranches": 16, "maxSearchRequests": 24, "researchDeadlineMs": 15000, "maxCostUsd": 0.35, "maxWallClockMs": 60000})
            self.assertEqual(sidecar["stop"], None)
            # The answer states `usage`, `timings` and `coverage` of the run, and the sidecar keeps them.
            usage = sidecar["usage"]
            known = KNOWN_USD[result["id"]]
            self.assertEqual((usage["estimatedCostUsd"], usage["pendingReservationCostUsd"], usage["uncertainCostUsd"]), (known, 0, 0))
            self.assertEqual(sidecar["coverage"], COVERAGE[result["id"]])
            self.assertEqual(list(sidecar["timings"]), STAGES[result["id"]])
            # The runner reports the charge that `usage` states. The reservation is no longer a charge that is not known.
            self.assertEqual(result["spend"], {"known_usd": known, "unknown_usd": 0.0, "reservation_usd": RESERVATION_USD})
            lines = [json.loads(line) for line in (output / batch.REPORTS / "draco" / f"{result['id']}.progress.jsonl").read_text(encoding="utf-8").splitlines()]
            types = [line["type"] for line in lines if "type" in line]
            self.assertEqual((types[0], types[-1]), ("run.started", "run.terminal"))
        for result in results[:2]:
            report = (output / result["report"]).read_text(encoding="utf-8")
            self.assertGreater(len(report), 200)
            sidecar = self.sidecar(output, result["id"])
            self.assertEqual(sidecar["verification_status"], "verified")
            self.assertIsNotNone(sidecar["latency_seconds"]["first_finding"])
            types = [json.loads(line)["type"] for line in (output / batch.REPORTS / "draco" / f"{result['id']}.progress.jsonl").read_text(encoding="utf-8").splitlines() if '"type"' in line]
            self.assertIn("finding.upserted", types)
            self.assertIn("report.completed", types)
        self.assertEqual((results[2]["report"], self.sidecar(output, results[2]["id"])["verification_status"]), (None, None))
        spend = summary["research"]["spend"]
        # The charges of the three runs are known: 0.004399 + 0.003271 + 0.002154. The budget of 6.00 USD loses that sum.
        self.assertEqual((spend["known_usd"], spend["unknown_usd"], spend["tasks_without_a_known_spend"]), (0.009824, 0.0, 0))
        self.assertEqual((summary["budget"]["unknown_usd"], summary["budget"]["available_usd"], summary["ok"]), (0.0, 5.990176, False))
        self.assertEqual([(entry["task"], entry["status"], entry["reason"] == result["reason"]) for entry, result in zip(summary["unfinished"], results)], [("draco:d-0", "partial", True), ("draco:d-1", "partial", True), ("draco:d-2", "failed", True)])
        run = json.loads((output / batch.RUN_FILE).read_text(encoding="utf-8"))
        self.assertEqual((run["system"]["api_origin"], run["system"]["openapi_version"], run["writer_label"], run["writer_mode"]), (origin, "1.0.0", "operations", "default"))
        self.assertEqual(run["ceiling_limits"], {"maxCostUsd": 0.35, "maxWallClockMs": 60000, "evidenceDeadlineMs": 15000})
        self.assertEqual(run["build"], {"source": "option", "commit": "service-test", "dirty": None, "changes": None, "changes_sha256": None})

    def test_the_options_lower_the_limits_that_the_service_enforces_on_a_run(self):
        origin = self.start()
        _, results, output = self.run_batch(origin, questions(1), max_cost_usd=0.2, max_wall_clock_ms=30000)
        sidecar = self.sidecar(output, results[0]["id"])
        self.assertEqual((sidecar["limits"]["maxCostUsd"], sidecar["limits"]["maxWallClockMs"]), (0.2, 30000))
        self.assertEqual(results[0]["spend"]["reservation_usd"], 0.2)

    def test_a_run_at_the_time_limit_of_the_runner_is_cancelled_on_the_service_before_its_result(self):
        origin = self.start()
        prompts = questions(3)
        summary, results, output = self.run_batch(origin, prompts, concurrency=3, timeout_seconds=0.01)
        self.assertEqual([(result["status"], result["reason"], result["stop_confirmed"], result["report"]) for result in results], [("timed_out", "timeout", True, None)] * 3)
        for result in results:
            self.assertEqual(result["run_status"], "cancelled")
            self.assertEqual(self.sidecar(output, result["id"])["stop"]["requested"], True)
            self.assertFalse((output / batch.REPORTS / "draco" / f"{result['id']}.md").exists())
        self.assertEqual((summary["research"]["timed_out"], summary["research"]["reports"], summary["ok"]), (3, 0, False))
        # The batch makes new runs with new keys: no result of the earlier batch comes back for a task.
        _, again, _ = self.run_batch(origin, prompts, concurrency=3)
        self.assertTrue(all(result["status"] == "partial" for result in again))
        self.assertTrue({result["run_id"] for result in again}.isdisjoint({result["run_id"] for result in results}))

    def test_a_key_that_the_service_needs_ends_the_batch_before_its_first_run(self):
        origin = self.start(key="bench-secret")
        prompts = questions(1)
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(ValueError) as caught:
            self.run_batch(origin, prompts)
        self.assertIn("refused a read before the batch: unauthorized", str(caught.exception))
        summary, results, _ = self.run_batch(origin, prompts, api_key="bench-secret")
        self.assertEqual([(result["status"], result["reason"] in ("sufficient", "low_expected_value")) for result in results], [("partial", True)])
