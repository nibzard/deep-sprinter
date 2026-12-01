import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

from eval.harness.datasets import Task
from eval.harness.legacy import legacy_arguments, legacy_command, report_paths, run_legacy

STUB = Path(__file__).with_name("legacy_stub.py")
COMMAND = [sys.executable, "-B", str(STUB)]


def task(topic):
    return Task("draco", "t-1", 0, topic, (), {})


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A stopped process can stay as a zombie until a parent collects it. A zombie does not run.
    try:
        state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
    except OSError:
        return False
    return state != "Z"


class CommandTests(unittest.TestCase):
    def test_the_command_names_the_bridge_of_the_checkout_and_a_task_adds_its_arguments(self):
        self.assertEqual(legacy_command(Path("/checkouts/legacy")), ["bun", "run", "/checkouts/legacy/src/bench.ts"])
        self.assertEqual(
            legacy_arguments("What is the weight limit?", Path("/o/t-1.md"), Path("/o/t-1.usage.json"), "deep", 5),
            ["--topic", "What is the weight limit?", "--output", "/o/t-1.md", "--usage-output", "/o/t-1.usage.json",
             "--depth", "deep", "--max-sources", "5"],
        )

    def test_the_report_and_its_usage_sidecar_are_absolute_and_follow_the_stored_layout(self):
        report, usage = report_paths(Path("out"), "draco", "t-1")
        self.assertTrue(report.is_absolute())
        self.assertEqual((report.parent.name, report.name, usage.name), ("draco", "t-1.md", "t-1.usage.json"))


class RunTests(unittest.TestCase):
    def run_task(self, topic, timeout=30):
        # The helper returns the result, the text of each file of the report directory, and the directory of the child.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            report, usage = report_paths(root / "responses", "draco", "t-1")
            result = run_legacy(
                COMMAND, task(topic), report, usage, directory=root, timeout=timeout, cache_key="run-1:draco:t-1"
            )
            files = {path.name: path.read_text(encoding="utf-8") for path in sorted(report.parent.iterdir())}
        return result, files, str(root)

    def test_a_completed_task_passes_only_the_prompt_and_states_what_the_child_wrote(self):
        result, files, directory = self.run_task("completed")
        self.assertEqual((result.status, result.exit_code, result.error, result.task_id), ("completed", 0, None, "t-1"))
        self.assertEqual(files["t-1.md"], "# Report\n\nThe gate closed.\n")
        self.assertEqual(json.loads(files["t-1.meta.json"]), {"mode": "survey"})
        received = json.loads(files["t-1.usage.json"])
        self.assertEqual(received["arguments"], {
            "--topic": "completed", "--output": str(result.report), "--usage-output": str(result.usage),
            "--depth": "quick", "--max-sources": "10",
        })
        self.assertEqual((received["cache"], received["max"], received["directory"]), ("run-1:draco:t-1", "30", directory))
        self.assertEqual(result.meta.name, "t-1.meta.json")
        self.assertGreaterEqual(result.seconds, 0)

    def test_a_failed_task_keeps_its_exit_code_and_the_error_text_of_the_child(self):
        result, files, _ = self.run_task("failed")
        self.assertEqual((result.status, result.exit_code), ("failed", 1))
        self.assertEqual(result.error, "Task failed: the provider refused the request.")
        self.assertEqual((result.report, result.usage, result.meta), (None, None, None))
        self.assertEqual(files, {})

    def test_an_exit_without_a_report_is_a_failure(self):
        result, _, _ = self.run_task("noreport")
        self.assertEqual((result.status, result.exit_code), ("failed", 0))
        self.assertEqual(result.error, "The legacy harness exited with status 0 and wrote no report.")
        self.assertEqual((result.report, result.usage.name), (None, "t-1.usage.json"))

    @unittest.skipUnless(Path("/proc/self").exists(), "This test reads the state of a process from the proc file system.")
    def test_a_timed_out_task_stops_the_child_and_the_process_that_it_started(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            report, usage = report_paths(root, "draco", "t-1")
            start = time.monotonic()
            result = run_legacy(
                COMMAND, task("hang"), report, usage, directory=root, timeout=3, cache_key="run-1:draco:t-1"
            )
            self.assertLess(time.monotonic() - start, 30)
            self.assertEqual((result.status, result.exit_code, result.error), ("timed_out", None, "Timed out after 3 seconds."))
            self.assertEqual((result.report, result.usage, result.meta), (None, None, None))
            pids = json.loads(report.with_suffix(".pids").read_text(encoding="utf-8"))
            deadline = time.monotonic() + 10
            while any(alive(pid) for pid in pids) and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertEqual([alive(pid) for pid in pids], [False, False])
