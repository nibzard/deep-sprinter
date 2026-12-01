"""The commands of the evaluation harness. Run them from the repository root with `python3 -B -m eval.harness COMMAND`."""

import argparse
import json
import os
from pathlib import Path

from . import batch, datasets, legacy, manifests, runner, scoring
from .batch import DEFAULT_CACHE, EVAL, MANIFESTS
from .modegolden import score_reports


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
    bench.add_argument("--max-cost-usd", type=float, help="The cost limit of one run. The default is the ceiling of the preset.")
    bench.add_argument("--max-wall-clock-ms", type=int, help="The wall-clock limit of one run. The default is the ceiling of the preset.")
    bench.add_argument(
        "--timeout-s",
        type=float,
        help="The time limit of the runner for one task. The default is the wall-clock limit of the run, plus 60 seconds. The runner cancels a run at that limit.",
    )
    bench.add_argument("--poll-interval-s", type=float, default=runner.DEFAULT_POLL_INTERVAL, help="The seconds between two observations of a run.")
    _batch_options(bench, runner.DEFAULT_CONCURRENCY)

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


def output_of(args) -> tuple[Path, str | None]:
    """
    The directory of the batch and the identifier that the batch gets. Without `--output`, the directory is new under
    the default path, and its name is the identifier of the batch.
    """
    if args.output is not None:
        return args.output, None
    batch_id = batch.new_batch_id()
    return batch.DEFAULT_OUTPUT / batch_id, batch_id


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
            max_cost_usd=args.max_cost_usd,
            max_wall_clock_ms=args.max_wall_clock_ms,
            budget_usd=args.budget_usd,
            concurrency=args.concurrency,
            timeout_seconds=args.timeout_s,
            poll_interval_seconds=args.poll_interval_s,
            build=args.build,
            conditions=conditions(args.condition),
        ),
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
        if args.command == "score-modegolden":
            result = score_reports(args.reports, args.key)
        elif args.command == "select-heldout":
            result = manifests.select_heldout(args.development, {"draco": args.draco, "researchrubrics": args.researchrubrics})
        elif args.command == "score-verdicts":
            result = score_verdicts(args)
        else:
            fetch_datasets(args.manifest, args.cache)
            return
        write_json(args.output, result)
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"{args.command}: {error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
