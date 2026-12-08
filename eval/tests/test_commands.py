"""The commands of the harness: each one reaches its function, and each one has its row in `eval/README.md`."""

import contextlib
import io
import os
from pathlib import Path
import re
import unittest
from unittest import mock

from eval.harness import __main__ as cli

README = Path(cli.EVAL) / "README.md"
COMMANDS = ("score-modegolden", "fetch-datasets", "select-heldout", "score-verdicts", "bench", "bench-legacy", "judge", "score", "report", "agreement")
SHARED = "--manifest --cache --limit --output --budget-usd --concurrency --retrieval --condition --build".split()
TASKS = "--manifest --cache --limit".split()
BENCH = sorted(["--api", "--api-key-env", "--depth", "--optimize-for", "--writer-mode", "--sota-writer-label", "--max-cost-usd", "--max-wall-clock-ms", "--timeout-s", "--poll-interval-s", "--pause-s", "--judge", "--pilot", *SHARED])
LEGACY = sorted(["--checkout", "--command", "--task-reserve-usd", "--timeout-s", "--depth", "--max-sources", "--cache-prefix", "--cache-condition", "--resume", "--judge", "--pilot", *SHARED])
JUDGE = sorted(["--batch", "--reports", "--judge", "--pilot", "--writer-label", "--writer-mode", "--name", "--retrieval", "--output", "--budget-usd", "--concurrency", "--condition", "--build", *TASKS])
SCORE = sorted(["--batch", "--judge", "--output", *TASKS])
REPORT = sorted("--baseline --candidate --allow-same-family --output".split())
AGREEMENT = sorted(["--batch", "--judge", "--reference", "--tolerance", "--output", *TASKS])
GRADED = ("bench", "bench-legacy", "judge", "score", "report", "agreement")


class CommandTests(unittest.TestCase):
    def options_of(self, command: str) -> list[str]:
        """ Each option of one command, from its help text. `argparse` ends `--help` with `SystemExit(0)`. """
        with contextlib.redirect_stdout(io.StringIO()) as printed, self.assertRaises(SystemExit) as stopped:
            cli.build_parser().parse_args([command, "--help"])
        self.assertEqual(stopped.exception.code, 0)
        return sorted(set(re.findall(r"(--[a-z][a-z-]*)", printed.getvalue())) - {"--help"})

    def test_the_parser_knows_its_commands(self):
        listed = re.search(r"\{([a-z,-]+)\}", cli.build_parser().format_help()).group(1).split(",")
        self.assertEqual(sorted(listed), sorted(COMMANDS))

    def test_each_command_has_its_row_in_the_table_commands_of_the_readme(self):
        readme = README.read_text(encoding="utf-8")
        table = readme[readme.index("## Commands") : readme.index("## Later tasks")]
        rows = [line for line in table.splitlines() if line.startswith("| `")]
        # Each row has three columns: the command, the stage and the purpose.
        self.assertTrue(rows and all(row.count("|") == 4 for row in rows))
        named = [match.group(1) for row in rows if (match := re.search(r"eval\.harness ([a-z-]+)", row))]
        self.assertEqual(sorted(named), sorted(COMMANDS))

    def test_each_option_of_each_command_is_in_the_readme(self):
        readme = README.read_text(encoding="utf-8")
        for command in GRADED:
            options = self.options_of(command)
            self.assertGreater(len(options), 3, command)
            for option in options:
                with self.subTest(command=command, option=option):
                    self.assertIn(option, readme)

    def test_each_command_has_its_options(self):
        self.assertEqual(self.options_of("bench"), BENCH)
        self.assertEqual(self.options_of("bench-legacy"), LEGACY)
        for command, options in (("judge", JUDGE), ("score", SCORE), ("report", REPORT), ("agreement", AGREEMENT)):
            with self.subTest(command=command):
                self.assertEqual(self.options_of(command), options)

    def test_the_defaults_of_the_two_commands_are_those_of_the_readme(self):
        parser = cli.build_parser()
        legacy = parser.parse_args(["bench-legacy", "--task-reserve-usd", "0.35", "--retrieval", "the test conditions"])
        bench = parser.parse_args(["bench", "--api", "http://127.0.0.1:1", "--retrieval", "the test conditions"])
        self.assertEqual((legacy.timeout_s, legacy.depth, legacy.max_sources, legacy.cache_condition, legacy.concurrency, legacy.resume), (900, "quick", 10, "cold", 6, False))
        self.assertEqual((bench.depth, bench.optimize_for, bench.writer_mode, bench.concurrency, bench.poll_interval_s, bench.pause_s, bench.api_key_env), ("quick", "balanced", "default", 4, cli.runner.DEFAULT_POLL_INTERVAL, 0.0, "DEEP_SPRINTER_API_KEY"))
        self.assertEqual((bench.timeout_s, bench.max_cost_usd, bench.max_wall_clock_ms, legacy.budget_usd, bench.budget_usd), (None, None, None, 6.0, 6.0))
        # The test reads the README without its line breaks, so a sentence can wrap.
        readme = " ".join(README.read_text(encoding="utf-8").split())
        # The defaults of the commands of the results.
        graded = parser.parse_args(["judge", "--reports", "reports", "--judge", "stub"])
        agreement = parser.parse_args(["agreement", "--batch", "b", "--reference", "draco=x=y", "--output", "o.json"])
        self.assertEqual((graded.budget_usd, graded.concurrency, graded.writer_mode, graded.name, graded.retrieval), (1.8, 4, "default", "stored", "not stated"))
        self.assertEqual((agreement.tolerance, cli.report_defaults(parser)), (0.03, {name: getattr(graded, name) for name in cli.REPORT_OPTIONS}))
        for text in ("The default is 900 seconds", "The default is 4 for `bench`, and 6 for `bench-legacy`", "`--max-sources` is 10 by default", "The default is `cold`", "The default is 6.00 USD", "The default is `DEEP_SPRINTER_API_KEY`", "The default is `balanced`", "The default is 1.80 USD", "The default is 0.03, three points"):
            self.assertIn(text, readme)

    def test_the_options_that_a_command_needs_end_it_with_a_message(self):
        # The usage line names each option. So the test reads the last line of the message only.
        for command, line, missing in (("bench", ["--retrieval", "the test conditions"], "--api"), ("bench", ["--api", "http://127.0.0.1:1"], "--retrieval"), ("bench-legacy", ["--retrieval", "the test conditions"], "--task-reserve-usd")):
            with self.subTest(command=command, missing=missing), contextlib.redirect_stderr(io.StringIO()) as printed, self.assertRaises(SystemExit) as stopped:
                cli.main([command, *line])
            self.assertEqual(stopped.exception.code, 2)
            self.assertTrue(printed.getvalue().splitlines()[-1].endswith(f"{command}: error: the following arguments are required: {missing}"), printed.getvalue()[-300:])

    def test_a_condition_without_a_name_is_refused_before_the_batch(self):
        for value in ("=parallel", " =parallel"):
            with self.subTest(value=value), contextlib.redirect_stderr(io.StringIO()) as printed_error, self.assertRaises(SystemExit) as stopped:
                cli.main(["bench", "--api", "http://127.0.0.1:1", "--retrieval", "the test conditions", "--condition", value])
            self.assertEqual(stopped.exception.code, 1)
            self.assertIn(f"bench: {value!r} is not a condition of the form NAME=VALUE.", printed_error.getvalue())

    def test_each_command_reaches_its_function(self):
        with contextlib.redirect_stdout(io.StringIO()):
            with mock.patch.object(cli, "fetch_datasets") as fetch:
                cli.main(["fetch-datasets", "--manifest", "manifest.json", "--cache", "cache"])
            fetch.assert_called_once_with(Path("manifest.json"), Path("cache"))
            with mock.patch.object(cli, "score_reports", return_value={"cases": 4}) as reports, mock.patch.object(cli, "write_json") as write:
                cli.main(["score-modegolden", "--reports", "reports", "--key", "key.json", "--output", "scores.json"])
            reports.assert_called_once_with(Path("reports"), Path("key.json"))
            write.assert_called_once_with(Path("scores.json"), {"cases": 4})
            with mock.patch.object(cli, "score_verdicts", return_value={"totals": {}}) as verdicts, mock.patch.object(cli, "write_json"):
                cli.main(["score-verdicts", "--benchmark", "researchrubrics", "--dataset", "rows.jsonl", "--verdicts", "verdicts", "--output", "scores.json"])
            self.assertEqual(verdicts.call_args.args[0].benchmark, "researchrubrics")
            # The option `--command` of `bench-legacy` once took the place of the name of the command.
            with mock.patch.object(cli.runner, "http_batch", return_value={"ok": True}) as http_batch, mock.patch.dict(os.environ, {"BENCH_TEST_KEY": "the-key-of-the-test"}):
                self.assertEqual(cli.main(["bench", "--api", "http://127.0.0.1:1", "--retrieval", "the test conditions", "--condition", "search=parallel", "--api-key-env", "BENCH_TEST_KEY"]), 0)
                self.assertEqual(http_batch.call_args.args[0].api_key, "the-key-of-the-test")
                # A variable that is empty gives an open API, so the batch sends no key.
                with mock.patch.dict(os.environ, {"BENCH_TEST_KEY": ""}):
                    cli.main(["bench", "--api", "http://127.0.0.1:1", "--retrieval", "the test conditions", "--api-key-env", "BENCH_TEST_KEY"])
                self.assertIsNone(http_batch.call_args.args[0].api_key)
                cli.main(["bench", "--api", "http://127.0.0.1:1", "--retrieval", "the test conditions", "--condition", "search=parallel"])
            options = http_batch.call_args.args[0]
            self.assertEqual((options.api, options.retrieval, options.conditions, options.budget_usd, options.depth), ("http://127.0.0.1:1", "the test conditions", (("search", "parallel"),), 6.0, "quick"))
            with mock.patch.object(cli.legacy, "legacy_batch", return_value={"ok": False}) as legacy_batch:
                code = cli.main(["bench-legacy", "--command", '["stand-in", "--flag"]', "--task-reserve-usd", "0.5", "--retrieval", "the test conditions", "--cache-condition", "warm"])
            self.assertEqual(code, 1)
            options = legacy_batch.call_args.args[0]
            self.assertEqual((options.command, options.task_reserve_usd, options.cache_condition, options.resume), (["stand-in", "--flag"], 0.5, "warm", False))
            # The four commands of the results read a batch or its scores.
            defaults = cli.report_defaults(cli.build_parser())
            with mock.patch.object(cli, "judge_command", return_value=0) as judge:
                self.assertEqual(cli.main(["judge", "--reports", "reports", "--judge", "stub"]), 0)
            self.assertEqual((judge.call_args.args[0].command, judge.call_args.args[0].reports, judge.call_args.args[0].judge, judge.call_args.args[1]), ("judge", Path("reports"), "stub", defaults))
            scored = {"batch": "b"}
            manifest, cache = cli.MANIFESTS / "development-v1.json", cli.DEFAULT_CACHE
            with mock.patch.object(cli.results, "score_batch", return_value=scored) as score_batch, mock.patch.object(cli, "write_json") as write:
                cli.main(["score", "--batch", "batch", "--judge", "stub", "--limit", "2", "--output", "scores.json"])
            score_batch.assert_called_once_with(Path("batch"), judge="stub", manifest=manifest, cache=cache, limit=2)
            write.assert_called_once_with(Path("scores.json"), scored)
            with mock.patch.object(cli.batch, "read_json", side_effect=[{"side": "baseline"}, {"side": "candidate"}]) as read_json, mock.patch.object(cli.results, "compare", return_value={"compared": True}) as compare, mock.patch.object(cli.results, "report_lines", return_value=["line"]) as report_lines, mock.patch.object(cli, "write_json") as write, contextlib.redirect_stdout(io.StringIO()) as printed:
                cli.main(["report", "--baseline", "baseline.json", "--candidate", "candidate.json", "--allow-same-family", "--output", "comparison.json"])
            self.assertEqual([call.args for call in read_json.call_args_list], [(Path("baseline.json"),), (Path("candidate.json"),)])
            compare.assert_called_once_with({"side": "baseline"}, {"side": "candidate"}, allow_same_family=True)
            self.assertEqual((printed.getvalue(), write.call_args.args), ("line\n", (Path("comparison.json"), {"compared": True})))
            entries = [("draco", 0, None)]
            with mock.patch.object(cli.results, "score_batch", return_value=scored), mock.patch.object(cli.results, "tasks_of", return_value=entries) as tasks_of, mock.patch.object(cli.results, "agreement_batch", return_value={"agreement": True}) as agreement_batch, mock.patch.object(cli.results, "agreement_lines", return_value=["agreement line"]), mock.patch.object(cli, "write_json") as write, contextlib.redirect_stdout(io.StringIO()) as printed:
                cli.main(["agreement", "--batch", "batch", "--reference", "draco=haiku=dir", "--reference", "draco=haiku-two=dir-two", "--tolerance", "0.1", "--output", "agreement.json"])
            tasks_of.assert_called_once_with(Path("batch"), manifest, cache, None)
            agreement_batch.assert_called_once_with(scored, {"draco": {"haiku": "dir", "haiku-two": "dir-two"}}, entries, tolerance=0.1)
            self.assertEqual((printed.getvalue(), write.call_args.args), ("agreement line\n", (Path("agreement.json"), {"agreement": True})))
