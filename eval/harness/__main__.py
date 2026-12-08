"""The commands of the evaluation harness. Run them from the repository root with `python3 -B -m eval.harness COMMAND`."""

import argparse
import json
import os
from pathlib import Path

from . import batch, datasets, grading, judges, legacy, manifests, results, runner, scoring, stored
from .batch import DEFAULT_CACHE, EVAL, MANIFESTS
from .modegolden import score_reports

PILOT = "State that the use of the judge is a measurement of a pilot. The routine use of a judge waits for the human check of T045."
""" The options of the command `judge` that state the reports of `--reports`. A batch states them in its record. """
REPORT_OPTIONS = ("writer_label", "writer_mode", "name", "retrieval", "output", "budget_usd")


def write_json(path, value) -> None:
    Path(path).write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def _batch_options(command: argparse.ArgumentParser, concurrency: int) -> None:
    """ The options that the two benchmark commands share. """
    command.add_argument("--manifest", type=Path, default=MANIFESTS / "development-v1.json", help="The manifest that names the tasks.")
    command.add_argument("--cache", type=Path, default=DEFAULT_CACHE, help="A directory with the pinned dataset files.")
    command.add_argument("--limit", type=int, help="Keep only the first N tasks of the manifest.")
    command.add_argument("--output", type=Path, help=f"A new directory for the batch. The default is a new directory under {batch.DEFAULT_OUTPUT}.")
    command.add_argument("--budget-usd", type=float, default=batch.DEFAULT_BUDGET_USD, help="The budget of the batch. The research stage and the grading stage share it.")
    command.add_argument("--concurrency", type=int, default=concurrency, help="The number of tasks that run at the same time.")
    command.add_argument("--retrieval", required=True, help="The retrieval conditions of the deployment, for the record of the batch.")
    command.add_argument(
        "--condition",
        action="append",
        default=[],
        metavar="NAME=VALUE",
        help="A condition of the batch to record, such as search=parallel,exa. Repeat the option for each condition.",
    )
    command.add_argument("--build", help="The commit of the build under test, when the system runs from another tree than this harness.")


def _task_options(command: argparse.ArgumentParser) -> None:
    """ The options that give the tasks of a batch to a command that reads a batch. """
    command.add_argument("--manifest", type=Path, default=MANIFESTS / "development-v1.json", help="The manifest that names the tasks of the batch.")
    command.add_argument("--cache", type=Path, default=DEFAULT_CACHE, help="A directory with the pinned dataset files.")
    command.add_argument("--limit", type=int, help="The number of tasks that the batch kept from the start of its manifest.")


def _judge_use(command: argparse.ArgumentParser, purpose: str, *, required: bool = False) -> None:
    """ The options that name a judge and state that its use is a pilot. """
    command.add_argument("--judge", metavar="NAME", required=required, help=f"{purpose} The judges are in eval/judges.json.")
    command.add_argument("--pilot", action="store_true", help=PILOT)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Run local evaluation commands. Report generation and grading are separate stages.")
    commands = parser.add_subparsers(dest="command", required=True)

    score = commands.add_parser("score-modegolden", help="Grade the saved reports of a modegolden replay. This stage makes no model call.")
    score.add_argument("--reports", type=Path, required=True, help="The directory with the files <case>.md.")
    score.add_argument("--key", type=Path, default=EVAL / "modegolden" / "key.json")
    score.add_argument("--output", type=Path, required=True)

    fetch = commands.add_parser("fetch-datasets", help="Download the two pinned dataset files into a cache, or confirm that the cache has them.")
    fetch.add_argument("--manifest", type=Path, default=MANIFESTS / "development-v1.json", help="The manifest that pins the datasets.")
    fetch.add_argument("--cache", type=Path, default=DEFAULT_CACHE, help="A directory outside the repository.")

    heldout = commands.add_parser("select-heldout", help="Write the held-out manifest from two pinned dataset files.")
    heldout.add_argument("--development", type=Path, default=MANIFESTS / "development-v1.json")
    heldout.add_argument("--draco", type=Path, required=True, help="The pinned file test.jsonl of DRACO.")
    heldout.add_argument("--researchrubrics", type=Path, required=True, help="The pinned file processed_data.jsonl of ResearchRubrics.")
    heldout.add_argument("--output", type=Path, required=True)

    verdicts = commands.add_parser("score-verdicts", help="Score stored verdict files of one benchmark. This stage makes no model call.")
    verdicts.add_argument("--benchmark", choices=datasets.BENCHMARKS, required=True)
    verdicts.add_argument("--dataset", type=Path, required=True, help="The pinned dataset file of that benchmark.")
    verdicts.add_argument("--verdicts", type=Path, required=True, help="The directory with the files <task id>.jsonl.")
    verdicts.add_argument("--manifest", type=Path, default=MANIFESTS / "development-v1.json", help="The manifest that pins the dataset.")
    verdicts.add_argument(
        "--all-tasks",
        action="store_true",
        help="Score each task of the dataset that has a verdict file. Without it, only the tasks of the manifest are scored.",
    )
    verdicts.add_argument("--output", type=Path, required=True)

    bench = commands.add_parser("bench", help="Run the tasks of a manifest through POST /v1/research-runs, and store their reports.")
    bench.add_argument("--api", required=True, help="The origin of the API, for example http://127.0.0.1:3001.")
    bench.add_argument(
        "--api-key-env",
        default="DEEP_SPRINTER_API_KEY",
        help="The name of the environment variable that holds the key of the API. An empty variable gives an open API.",
    )
    bench.add_argument("--depth", choices=tuple(runner.MODES), default="quick", help="The depth of each run. `quick` is the Fast research mode.")
    bench.add_argument("--optimize-for", choices=runner.OPTIMIZE_FOR, default="balanced")
    bench.add_argument("--writer-mode", choices=runner.WRITER_MODES, default="default", help="The writer of the reports.")
    bench.add_argument(
        "--sota-writer-label",
        help="With --writer-mode sota: the model that writes the reports. /v1/capabilities does not name the frontier writer, and a comparison needs the family of the writer.",
    )
    bench.add_argument("--max-cost-usd", type=float, help="The cost limit of one run. The default is the ceiling of the preset.")
    bench.add_argument("--max-wall-clock-ms", type=int, help="The wall-clock limit of one run. The default is the ceiling of the preset.")
    bench.add_argument(
        "--timeout-s",
        type=float,
        help="The time limit of the runner for one task. The default is the wall-clock limit of the run, plus 60 seconds. The runner cancels a run at that limit.",
    )
    bench.add_argument("--poll-interval-s", type=float, default=runner.DEFAULT_POLL_INTERVAL, help="The seconds between two observations of a run.")
    bench.add_argument("--pause-s", type=float, default=0.0, help="The seconds that a task waits before it starts, after the first tasks of the pool. A provider that limits the tokens of a minute needs them between two runs.")
    _batch_options(bench, runner.DEFAULT_CONCURRENCY)
    _judge_use(bench, "Grade the stored reports after the research stage with the judge NAME.")

    baseline = commands.add_parser("bench-legacy", help="Run the tasks of a manifest in the legacy harness, or in a stand-in process.")
    baseline.add_argument("--checkout", type=Path, help="The upstream checkout at the pinned revision.")
    baseline.add_argument(
        "--command",
        dest="command_line",
        help='A JSON list with the command line of a stand-in for the legacy harness, for example \'["python3", "stub.py"]\'. It takes the arguments of a task.',
    )
    baseline.add_argument(
        "--task-reserve-usd",
        type=float,
        required=True,
        help="The amount that the batch reserves for one task. The legacy harness states no cost, so that amount stays charged.",
    )
    baseline.add_argument("--timeout-s", type=int, default=900, help="The time limit of one task. A timed-out child is stopped.")
    baseline.add_argument("--depth", choices=("quick", "deep"), default="quick")
    baseline.add_argument("--max-sources", type=int, default=10)
    baseline.add_argument("--cache-prefix", help="The first part of the cache key of each task. The default is the identifier of the batch.")
    baseline.add_argument("--cache-condition", default="cold", help="The cache condition of the batch, for its record.")
    baseline.add_argument("--resume", action="store_true", help="Resume the batch in --output. A task with a report and a usage file is skipped.")
    _batch_options(baseline, 6)
    _judge_use(baseline, "Grade the stored reports after the research stage with the judge NAME.")

    judge = commands.add_parser("judge", help="Grade stored reports with one judge of eval/judges.json. This stage makes no research run.")
    source = judge.add_mutually_exclusive_group(required=True)
    source.add_argument("--batch", type=Path, help="The directory of a batch of `bench` or of `bench-legacy`. The command grades its reports in that directory.")
    source.add_argument("--reports", type=Path, help="A directory with the stored reports <benchmark>/<task id>.md. The command copies them into a new directory of a batch.")
    _judge_use(judge, "The judge that grades the reports.", required=True)
    judge.add_argument("--writer-label", help="With --reports: the model that wrote the reports, for the record.")
    judge.add_argument("--writer-mode", choices=runner.WRITER_MODES, default="default", help="With --reports: `sota` when a frontier model wrote the reports.")
    judge.add_argument("--name", default="stored", help="With --reports: the name of the system that wrote the reports, for the record. The default is `stored`.")
    judge.add_argument("--retrieval", default="not stated", help="With --reports: the retrieval conditions of the runs that wrote the reports. The default is `not stated`.")
    judge.add_argument("--output", type=Path, help=f"With --reports: a new directory for the batch. The default is a new directory under {stored.JUDGED_OUTPUT}.")
    judge.add_argument("--budget-usd", type=float, default=batch.GRADING_ALLOWANCE_USD, help="With --reports: the budget of the batch for its grading calls. The default is 1.80 USD.")
    judge.add_argument("--concurrency", type=int, default=grading.DEFAULT_CONCURRENCY, help="The number of tasks that grade at the same time. The default is 4.")
    _task_options(judge)
    judge.add_argument(
        "--condition",
        action="append",
        default=[],
        metavar="NAME=VALUE",
        help="A condition of the batch to record, such as judge=repeat,2. Repeat the option for each condition.",
    )
    judge.add_argument("--build", help="The commit of the build under test, when the system runs from another tree than this harness.")

    score = commands.add_parser("score", help="Score the verdict records of one judge in a batch. The two benchmarks stay apart. This stage makes no model call.")
    score.add_argument("--batch", type=Path, required=True, help="The directory of a batch that a judge graded.")
    score.add_argument("--judge", metavar="NAME", help="A judge in eval/judges.json. The default is the judge that the record of the batch names.")
    _task_options(score)
    score.add_argument("--output", type=Path, required=True)

    report = commands.add_parser("report", help="Compare two scores of one judge: the changes, the wins and the losses, the counts of tasks and the length of the reports. This stage makes no model call.")
    report.add_argument("--baseline", type=Path, required=True, help="The file that `score` wrote for the baseline.")
    report.add_argument("--candidate", type=Path, required=True, help="The file that `score` wrote for the candidate.")
    report.add_argument("--allow-same-family", action="store_true", help="Compare although the judge is of the family of the SOTA writer. The result states that the comparison is not of another family.")
    report.add_argument("--output", type=Path, required=True)

    agreement = commands.add_parser("agreement", help="Measure the agreement of the judge of a batch with reference judges, criterion by criterion. This stage makes no model call.")
    agreement.add_argument("--batch", type=Path, required=True, help="The directory of a batch that a judge graded.")
    agreement.add_argument("--judge", metavar="NAME", help="A judge in eval/judges.json. The default is the judge that the record of the batch names.")
    agreement.add_argument(
        "--reference",
        action="append",
        required=True,
        default=[],
        metavar="BENCHMARK=NAME=DIR",
        help="A reference judge: its benchmark, its name and its directory with the verdict files <task id>.jsonl. Repeat the option for each reference.",
    )
    agreement.add_argument(
        "--tolerance",
        type=float,
        default=results.REGRADE_TOLERANCE,
        help=f"The tolerance of the score of the judge against the score of a reference. The default is {results.REGRADE_TOLERANCE}, three points.",
    )
    _task_options(agreement)
    agreement.add_argument("--output", type=Path, required=True)
    return parser


def fetch_datasets(manifest_path, cache_dir) -> None:
    manifest, _ = manifests.read_manifest(manifest_path, "development")
    for benchmark, pin in manifest["benchmarks"].items():
        path = datasets.fetch_dataset(pin, cache_dir)
        print(f"{benchmark} {path}")


def score_verdicts(args) -> dict:
    pin = manifests.read_manifest(args.manifest, "development")[0]["benchmarks"][args.benchmark]
    tasks = datasets.load_tasks(args.benchmark, datasets.read_rows(args.dataset, pin["sha256"]))
    if not args.all_tasks:
        tasks = datasets.select_tasks(tasks, pin, pin["tasks"])
    return {
        "version": 1,
        "dataset": {name: pin[name] for name in ("publisher", "revision", "file", "sha256")},
        **scoring.score_verdict_files(args.benchmark, tasks, args.verdicts),
    }


def conditions(values: list[str]) -> tuple[tuple[str, str], ...]:
    """ Each `NAME=VALUE` of the command line as a pair. """
    pairs = []
    for value in values:
        name, separator, member = value.partition("=")
        if not separator or not name.strip():
            raise ValueError(f"{value!r} is not a condition of the form NAME=VALUE.")
        pairs.append((name.strip(), member))
    return tuple(pairs)


def output_of(args, root=None) -> tuple[Path, str | None]:
    """
    The directory of the batch and the identifier that the batch gets. Without `--output`, the directory is new under
    `root`, and its name is the identifier of the batch. `root` defaults to the default output of `bench`.
    """
    if args.output is not None:
        return args.output, None
    batch_id = batch.new_batch_id()
    return (root or batch.DEFAULT_OUTPUT) / batch_id, batch_id


def judge_of(args):
    """
    The judge that `--judge` names, after the gate of the human check (T045). The result is `None` without `--judge`.
    The check is before the batch, so a batch makes no run before it knows that its judge can grade.
    """
    if args.judge is None:
        if args.pilot:
            raise ValueError("--pilot goes with --judge. It states that the use of the judge is a measurement of a pilot.")
        return None
    registry = judges.Registry()
    judges.check_use(registry, args.judge, args.pilot)
    return judges.judge_of(args.judge, registry=registry)


def references(values: list[str]) -> dict[str, dict[str, str]]:
    """ Each reference `BENCHMARK=NAME=DIR` as `{benchmark: {name: directory}}`. """
    stated: dict[str, dict[str, str]] = {}
    for value in values:
        parts = value.split("=", 2)
        if len(parts) != 3 or not all(parts) or parts[0] not in datasets.BENCHMARKS:
            raise ValueError(f"{value!r} is not a reference of the form BENCHMARK=NAME=DIR, with a benchmark of {', '.join(datasets.BENCHMARKS)}.")
        stated.setdefault(parts[0], {})[parts[1]] = parts[2]
    return stated


def bench_command(args) -> int:
    """ `bench`: the HTTP batch. The exit status is 0 when each task is complete, and 1 when work is unfinished. """
    output, batch_id = output_of(args)
    summary = runner.http_batch(
        runner.HttpOptions(
            api=args.api,
            output=output,
            retrieval=args.retrieval,
            api_key=os.environ.get(args.api_key_env) or None,
            manifest=args.manifest,
            cache=args.cache,
            limit=args.limit,
            depth=args.depth,
            optimize_for=args.optimize_for,
            writer_mode=args.writer_mode,
            sota_writer_label=args.sota_writer_label,
            max_cost_usd=args.max_cost_usd,
            max_wall_clock_ms=args.max_wall_clock_ms,
            budget_usd=args.budget_usd,
            concurrency=args.concurrency,
            timeout_seconds=args.timeout_s,
            poll_interval_seconds=args.poll_interval_s,
            pause_seconds=args.pause_s,
            build=args.build,
            conditions=conditions(args.condition),
        ),
        batch_id=batch_id,
        judge=judge_of(args),
    )
    return 0 if summary["ok"] else 1


def report_defaults(parser: argparse.ArgumentParser) -> dict:
    """ The defaults of the options of `judge` that go with `--reports`, as the parser states them. """
    empty = parser.parse_args(["judge", "--batch", "-", "--judge", "-"])
    return {name: getattr(empty, name) for name in REPORT_OPTIONS}


def judge_command(args, defaults: dict) -> int:
    """
    `judge`: the grading of stored reports. The exit status is 0 when each task is graded, and 1 when work is
    unfinished.
    """
    if args.batch is not None:
        stated = [f"--{name.replace('_', '-')}" for name in REPORT_OPTIONS if getattr(args, name) != defaults[name]]
        if stated:
            raise ValueError(f"{', '.join(stated)} go with --reports. The record of the batch states them.")
    registry = judges.Registry()
    judges.check_use(registry, args.judge, args.pilot)
    judge = judges.judge_of(args.judge, registry=registry)
    if args.batch is not None:
        summary = stored.grade_in_place(args.batch, judge, manifest=args.manifest, cache=args.cache, limit=args.limit, concurrency=args.concurrency)
    else:
        output, batch_id = output_of(args, stored.JUDGED_OUTPUT)
        summary = stored.stored_batch(
            stored.StoredOptions(
                reports=args.reports,
                label=args.writer_label,
                output=output,
                name=args.name,
                writer_mode=args.writer_mode,
                retrieval=args.retrieval,
                manifest=args.manifest,
                cache=args.cache,
                limit=args.limit,
                budget_usd=args.budget_usd,
                concurrency=args.concurrency,
                build=args.build,
                conditions=conditions(args.condition),
            ),
            judge=judge,
            batch_id=batch_id,
        )
    return 0 if summary["ok"] else 1


def stand_in(value: str | None) -> list[str] | None:
    """ The command line of the stand-in process for the legacy harness, as `--command` gives it. """
    if value is None:
        return None
    try:
        command = json.loads(value)
    except ValueError:
        command = None
    if not isinstance(command, list) or not command or not all(isinstance(part, str) for part in command):
        raise ValueError(f"--command must be a JSON list of strings with a program, not {value!r}.")
    return command


def legacy_command(args) -> int:
    """ `bench-legacy`: the batch of the legacy baseline. The exit status is that of `bench`. """
    output, batch_id = output_of(args)
    command = stand_in(args.command_line)
    summary = legacy.legacy_batch(
        legacy.LegacyOptions(
            output=output,
            retrieval=args.retrieval,
            task_reserve_usd=args.task_reserve_usd,
            checkout=args.checkout,
            command=command,
            manifest=args.manifest,
            cache=args.cache,
            limit=args.limit,
            budget_usd=args.budget_usd,
            concurrency=args.concurrency,
            timeout_seconds=args.timeout_s,
            depth=args.depth,
            max_sources=args.max_sources,
            cache_prefix=args.cache_prefix,
            cache_condition=args.cache_condition,
            resume=args.resume,
            build=args.build,
            conditions=conditions(args.condition),
        ),
        batch_id=None if args.resume else batch_id,
        judge=judge_of(args),
    )
    return 0 if summary["ok"] else 1


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "bench":
            return bench_command(args)
        if args.command == "bench-legacy":
            return legacy_command(args)
        if args.command == "judge":
            return judge_command(args, report_defaults(parser))
        if args.command == "score-modegolden":
            result = score_reports(args.reports, args.key)
        elif args.command == "select-heldout":
            result = manifests.select_heldout(args.development, {"draco": args.draco, "researchrubrics": args.researchrubrics})
        elif args.command == "score-verdicts":
            result = score_verdicts(args)
        elif args.command == "score":
            result = results.score_batch(args.batch, judge=args.judge, manifest=args.manifest, cache=args.cache, limit=args.limit)
        elif args.command == "report":
            result = results.compare(batch.read_json(args.baseline), batch.read_json(args.candidate), allow_same_family=args.allow_same_family)
            for line in results.report_lines(result):
                print(line)
        elif args.command == "agreement":
            scores = results.score_batch(args.batch, judge=args.judge, manifest=args.manifest, cache=args.cache, limit=args.limit)
            result = results.agreement_batch(scores, references(args.reference), results.tasks_of(args.batch, args.manifest, args.cache, args.limit), tolerance=args.tolerance)
            for line in results.agreement_lines(result):
                print(line)
        else:
            fetch_datasets(args.manifest, args.cache)
            return
        write_json(args.output, result)
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"{args.command}: {error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
